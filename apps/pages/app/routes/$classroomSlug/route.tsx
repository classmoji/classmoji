import {
  recordMemberOrNonMemberRefusal,
  recordMutationRefusal,
  recordRefusal,
} from '@classmoji/auth/refusal-audit';
import {
  useLoaderData,
  useRouteLoaderData,
  redirect,
  Outlet,
  useLocation,
  useMatch,
  useNavigate,
  useParams,
} from 'react-router';
import { useEffect, useRef, useState } from 'react';
import { gitUsername } from '@classmoji/utils';
import { webappClassUrl } from '@classmoji/utils/webapp-links';
import useLocalStorageState from 'use-local-storage-state';

import {
  PAGE_ESC_MESSAGE,
  buildHeightMessage,
  LEXICON_SEGMENT,
  buildLexiconNavMessage,
  buildNavMessage,
  parseViewportMessage,
  resolveEmbedParentOrigin,
  resolveNavGridHref,
} from './embedBridge.ts';
import { publishViewportSlice } from '~/components/embedViewport.ts';

import { ClassmojiService, getAuthSession } from '~/utils/db.server.ts';
import { sessionReadFailed } from '~/utils/sessionRead.server.ts';
import { reportError } from '@classmoji/utils/error-report';
import { recordAudit } from '~/utils/audit.server.ts';
import { impersonatorOf } from '~/utils/pageSections.server.ts';
import { findClassroomRole } from '~/utils/classroomRole.server.ts';
import { applyRoleCeiling, parseRoleCeiling } from '~/utils/roleCeiling.ts';
import { pageMutationBlocked } from '~/utils/auth.server.ts';
import { closeLivePageForDelete } from '~/utils/collab.server.ts';
import { assetResolveContext } from '~/utils/assetRefs.server.ts';
import { askMojiHostData } from '~/utils/askMoji.server.ts';
import { loadLexiconSidebarRow } from '~/utils/lexiconSidebar.server.ts';
import { headerImageRefs, withResolvedHeaderImages } from '~/utils/headerImages.ts';

import PagesLayout from '~/components/layout/PagesLayout.tsx';
import PagesSidebar from '~/components/layout/PagesSidebar.tsx';
import TopBar from '~/components/layout/TopBar.tsx';
import { CAME_FROM_PARAM, cameFromPath, cameFromStorageKey } from '~/utils/cameFrom.ts';
import type { PagesUser } from '~/types/pages.ts';
import AskMojiHost from '~/components/askMoji/AskMojiHost.tsx';
import { pageTitle, pageViewing } from '~/components/askMoji/askMojiProtocol.ts';

/**
 * Index route: displays different views based on user role.
 *
 * - Admin/Teacher → AdminDashboard (all pages, including drafts)
 * - Student/Assistant → StudentPageList (published pages)
 * - Unauthenticated → PublicLanding (public pages only) or redirect
 */
export const loader = async ({
  params,
  request,
}: {
  params: Record<string, string | undefined>;
  request: Request;
}) => {
  const { classroomSlug } = params;

  // Check if embedded (hide sidebar server-side to prevent flash)
  const url = new URL(request.url);
  const isEmbedded = url.searchParams.get('embed') === 'true';

  // Fetch classroom by slug
  const classroomRaw = await ClassmojiService.classroom.findBySlug(classroomSlug!);

  if (!classroomRaw) {
    throw new Response('Classroom not found', { status: 404 });
  }
  const classroom = classroomRaw as typeof classroomRaw & {
    avatar_url?: string;
    git_organization?: typeof classroomRaw.git_organization & {
      repo?: string;
      avatar_url?: string;
    };
  };

  // Try to get auth (nullable for public access)
  const authData = await getAuthSession(request).catch(sessionReadFailed);

  let view = 'public';
  let membership: { role: string } | null = null;
  let pages: Awaited<ReturnType<typeof ClassmojiService.page.findByClassroomId>> = [];

  // The embedding host asking to see no more than this role's capability —
  // see roleCeiling.ts. Only a real embed (the webapp's student/assistant
  // page view) sends this; anything else is ignored.
  const roleCeiling = parseRoleCeiling(url.searchParams.get('roleCeiling'));

  if (authData) {
    // Their role in this classroom: the highest of the rows they hold there, so
    // an owner also enrolled as a student gets the admin view — then clamped
    // down to the ceiling the host asked for, if any.
    const realRole = await findClassroomRole({
      userId: authData.userId,
      classroomId: classroom.id,
    });
    const role = realRole ? applyRoleCeiling(realRole, roleCeiling) : realRole;
    membership = role ? { role } : null;

    if (role) {
      if (role === 'OWNER' || role === 'TEACHER') {
        view = 'admin';
        // Admin sees all pages including drafts
        pages = await ClassmojiService.page.findByClassroomId(classroom.id, {
          includeClassroom: false,
          includeCreator: true,
        });
      } else {
        view = 'student';
        // Students/assistants see published pages only
        const allPages = await ClassmojiService.page.findByClassroomId(classroom.id, {
          includeClassroom: false,
        });
        pages = allPages.filter(p => !p.is_draft);
      }
    }
  }

  if (view === 'public') {
    // Show public non-draft pages
    const allPages = await ClassmojiService.page.findByClassroomId(classroom.id, {
      includeClassroom: false,
    });
    pages = allPages.filter(p => p.is_public && !p.is_draft);
  }

  // Header thumbnails carry a stored reference, exactly like a block does, so
  // they need the same render-time resolution — and the same lifetime rule as
  // the page render itself. That rule is per-PAGE, not per-list: a list mixes
  // public and members-only pages, and a thumbnail gets the lifetime its OWN
  // page earns, not the one the visitor's door would have implied. So the
  // refs are resolved in two passes, `week` then `month`, rather than one pass
  // on a tier picked from `view`. Staff can edit any of them and take `edit`
  // for the whole list in a single pass.
  //
  // A reference shared by a public and a members-only page is resolved twice
  // and the `month` pass wins, which is the correct direction: the file is
  // reachable by an anonymous reader either way.
  //
  // A failure here degrades to the stored references (the list still renders,
  // thumbnails may not) rather than 500ing a classroom's whole page list over
  // one image.
  const canEditPages = view === 'admin';
  const refGroups: Array<{ isPublic: boolean; refs: string[] }> = canEditPages
    ? [{ isPublic: false, refs: headerImageRefs(pages) }]
    : [
        { isPublic: false, refs: headerImageRefs(pages.filter(page => !page.is_public)) },
        { isPublic: true, refs: headerImageRefs(pages.filter(page => page.is_public)) },
      ];

  const resolvedRefs = new Map<string, string>();
  for (const group of refGroups) {
    if (group.refs.length === 0) continue;
    const assetCtx = assetResolveContext(
      classroom as unknown as Parameters<typeof assetResolveContext>[0],
      ClassmojiService.contentDelivery.tierFor({
        canEdit: canEditPages,
        isPublic: group.isPublic,
      })
    );
    if (!assetCtx) continue;
    try {
      const resolved = await ClassmojiService.contentDelivery.resolveMany(assetCtx, group.refs);
      for (const [ref, url] of resolved) resolvedRefs.set(ref, url);
    } catch (error) {
      console.warn('[pages] Header image resolution failed, rendering stored refs:', error);
    }
  }
  const resolvedPages =
    resolvedRefs.size > 0 ? withResolvedHeaderImages(pages, resolvedRefs) : pages;

  // The Ask Moji launcher: accepted members of this classroom only, never
  // inside the webapp's reader frame. Decided here from the session and the
  // classroom row; see utils/askMoji.server.ts.
  // The sidebar's pinned "Lexicon" row (its own rule, `lexiconSidebarRow`):
  // read only where the sidebar is drawn, never inside the webapp's frame.
  const lexicon =
    authData && membership && !isEmbedded
      ? await loadLexiconSidebarRow({
          userId: authData.userId,
          classroomId: classroom.id,
          roleCeiling,
        })
      : null;

  const askMoji = await askMojiHostData({
    userId: authData?.userId,
    classroom,
    embedded: isEmbedded,
  });

  // The top bar's way back: the Classmoji logo to the webapp, the class name to
  // this class's dashboard in the reader's own role tree (from the role resolved
  // above, never the client). A link target only: the webapp gates the route.
  const webappUrl = process.env.WEBAPP_URL || 'http://localhost:3000';
  const classHomeUrl = membership
    ? webappClassUrl(webappUrl, membership.role, classroom.slug, 'dashboard')
    : null;

  return {
    view,
    isEmbedded,
    // The single origin this document may talk to when embedded (null = stay
    // silent). Resolved from server config, with the URL's parentOrigin claim
    // used only as a cross-check — see embedBridge.ts.
    embedParentOrigin: resolveEmbedParentOrigin({
      isEmbedded,
      parentOriginParam: url.searchParams.get('parentOrigin'),
      webappUrl: process.env.WEBAPP_URL,
    }),
    classroom: {
      id: classroom.id,
      name: classroom.name,
      slug: classroom.slug,
      avatar_url: classroom.avatar_url,
      git_organization: classroom.git_organization
        ? {
            login: classroom.git_organization.login,
            repo: classroom.git_organization.repo,
            avatar_url: classroom.git_organization.avatar_url,
            provider: classroom.git_organization.provider,
          }
        : null,
    },
    pages: resolvedPages.map(p => ({
      id: p.id,
      title: p.title,
      slug: p.slug,
      is_draft: p.is_draft,
      is_public: p.is_public,
      show_in_student_menu: p.show_in_student_menu,
      header_image_url: p.header_image_url,
      updated_at: p.updated_at,
      creator: p.creator
        ? { login: gitUsername(p.creator as Parameters<typeof gitUsername>[0]) }
        : null,
    })),
    membership: membership ? { role: membership.role } : null,
    webappUrl,
    classHomeUrl,
    askMojiEnabled: askMoji.askMojiEnabled,
    askMojiOrigin: askMoji.askMojiOrigin,
    lexicon,
  };
};

/**
 * Actions for admin dashboard.
 */
export const action = async ({
  params,
  request,
}: {
  params: Record<string, string | undefined>;
  request: Request;
}) => {
  const { classroomSlug } = params;

  // All actions require staff access
  const authData = await getAuthSession(request);
  if (!authData) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const classroom = await ClassmojiService.classroom.findBySlug(classroomSlug!);

  if (!classroom) {
    return Response.json({ error: 'Classroom not found' }, { status: 404 });
  }

  // The highest of their roles here, as the loader reads it.
  const role = await findClassroomRole({ userId: authData.userId, classroomId: classroom.id });

  if (!role || !['OWNER', 'TEACHER'].includes(role)) {
    await recordMemberOrNonMemberRefusal(
      request,
      { userId: authData.userId, classroom, role },
      { tool: 'pages.list', reason: 'role' }
    );
    return Response.json({ error: 'Unauthorized' }, { status: 403 });
  }

  // Every intent here writes: in a LOCKED or UNPUBLISHED classroom only the
  // owner may (the rule the single-page action applies).
  await recordMutationRefusal(request, { userId: authData.userId, classroom, role }, 'pages.list');
  const blocked = pageMutationBlocked(classroom, role);
  if (blocked) return blocked;

  /**
   * One audit row per change, naming the page by id (and title or new value
   * where known). Written after the change; a failure to write it is reported
   * (`audit_miss`), never as a failed change.
   */
  const audit = async (
    action: 'CREATE' | 'UPDATE' | 'DELETE',
    pageId: string,
    tool: string,
    detail: Record<string, unknown> = {}
  ) => {
    await recordAudit(
      {
        user_id: authData.userId,
        classroom_id: classroom.id,
        role,
        action,
        resource_type: 'PAGES',
        resource_id: pageId,
        data: { tool, ...detail },
      },
      { impersonatedBy: impersonatorOf(authData) }
    );
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- form/JSON data has dynamic shape
  let data: Record<string, any>;
  const contentType = request.headers.get('Content-Type') || '';

  if (contentType.includes('application/json')) {
    data = await request.json();
  } else {
    const formData = await request.formData();
    data = Object.fromEntries(formData);
  }

  const { intent } = data;

  if (intent === 'create') {
    try {
      // Use provided title or fallback to timestamp-based unique title
      const baseTitle = data.title?.trim() || 'Untitled Page';
      let title = baseTitle;

      // Check if title already exists and make it unique if needed
      const existingPages = await ClassmojiService.page.findByClassroomId(classroom.id);
      const existingTitles = new Set(existingPages.map(p => p.title));

      let counter = 1;
      while (existingTitles.has(title)) {
        title = `${baseTitle} ${counter}`;
        counter++;
      }

      // Generate slug from title
      const baseSlug =
        title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'page';

      // Ensure slug is unique too
      let slug = baseSlug;
      counter = 1;
      const existingSlugs = new Set(existingPages.map(p => p.slug));
      while (existingSlugs.has(slug)) {
        slug = `${baseSlug}-${counter}`;
        counter++;
      }

      const page = await ClassmojiService.page.create({
        title,
        classroom_id: classroom.id,
        created_by: authData.userId,
        is_draft: true,
        content_path: `pages/${slug}`,
      });
      await audit('CREATE', page.id, 'pages.list.create', { title });
      return redirect(`/${classroomSlug}/${page.id}`);
    } catch (error: unknown) {
      if (ClassmojiService.planLimits.isContentLimitError(error)) {
        await recordRefusal(
          request,
          { userId: authData.userId, classroom, role },
          { tool: 'pages.list.create', reason: 'plan' }
        );
        return Response.json({ error: error.message }, { status: 403 });
      }
      reportError(error, { surface: 'pages.list_action', tags: { intent: 'create' } });
      return Response.json(
        { error: error instanceof Error ? error.message : 'Unknown error' },
        { status: 500 }
      );
    }
  }

  // For page-scoped actions, verify the page belongs to this classroom
  // to prevent cross-classroom mutation via crafted pageId.
  if (['delete', 'toggle-menu', 'update-status'].includes(intent)) {
    if (!data.pageId) {
      return Response.json({ error: 'Missing pageId' }, { status: 400 });
    }
    const page = await ClassmojiService.page.findById(data.pageId);
    if (!page || page.classroom_id !== classroom.id) {
      return Response.json({ error: 'Page not found' }, { status: 404 });
    }
  }

  if (intent === 'delete') {
    try {
      // A live-edited page's room is closed first: the collab server saves
      // what it holds and disconnects its editors before the page goes.
      const page = await ClassmojiService.page.findById(data.pageId, { includeClassroom: true });
      if (page) {
        const closed = await closeLivePageForDelete(page);
        if (!closed.ok) {
          return Response.json(
            { error: 'This page could not be deleted right now. Try again.' },
            { status: 503 }
          );
        }
      }
      await ClassmojiService.page.deletePage(data.pageId);
      await audit('DELETE', String(data.pageId), 'pages.list.delete', {
        ...(page ? { title: page.title } : {}),
      });
      // Return redirect instead of JSON response
      return redirect(`/${classroomSlug}`);
    } catch (error: unknown) {
      reportError(error, { surface: 'pages.list_action', tags: { intent: 'delete' } });
      return Response.json(
        { error: error instanceof Error ? error.message : 'Unknown error' },
        { status: 500 }
      );
    }
  }

  if (intent === 'toggle-menu') {
    if (typeof data.show !== 'boolean') {
      return Response.json({ error: 'show must be true or false' }, { status: 400 });
    }
    try {
      await ClassmojiService.page.quickUpdate(data.pageId, {
        show_in_student_menu: data.show,
        updated_at: new Date(),
      });
      await audit('UPDATE', String(data.pageId), 'pages.list.toggle-menu', {
        field: 'show_in_student_menu',
        value: data.show,
      });
      return Response.json({ success: true });
    } catch (error: unknown) {
      reportError(error, { surface: 'pages.list_action', tags: { intent: 'toggle-menu' } });
      return Response.json(
        { error: error instanceof Error ? error.message : 'Unknown error' },
        { status: 500 }
      );
    }
  }

  if (intent === 'update-status') {
    for (const field of ['is_draft', 'is_public'] as const) {
      if (field in data && typeof data[field] !== 'boolean') {
        return Response.json({ error: `${field} must be true or false` }, { status: 400 });
      }
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic page update fields from form data
      const updates: Record<string, any> = { updated_at: new Date() };
      if ('is_draft' in data) updates.is_draft = data.is_draft;
      if ('is_public' in data) updates.is_public = data.is_public;

      await ClassmojiService.page.quickUpdate(data.pageId, updates);
      await audit('UPDATE', String(data.pageId), 'pages.list.update-status', {
        field: 'status',
        ...('is_draft' in updates ? { is_draft: updates.is_draft } : {}),
        ...('is_public' in updates ? { is_public: updates.is_public } : {}),
      });
      return Response.json({ success: true });
    } catch (error: unknown) {
      reportError(error, { surface: 'pages.list_action', tags: { intent: 'update-status' } });
      return Response.json(
        { error: error instanceof Error ? error.message : 'Unknown error' },
        { status: 500 }
      );
    }
  }

  return Response.json({ error: 'Invalid action' }, { status: 400 });
};

const ClassroomLayout = () => {
  const {
    isEmbedded,
    embedParentOrigin,
    classroom,
    pages,
    membership,
    webappUrl,
    classHomeUrl,
    askMojiEnabled,
    askMojiOrigin,
    lexicon,
  } = useLoaderData<typeof loader>();
  // The signed-in reader, for the top bar's avatar; the root loader already has it.
  const rootData = useRouteLoaderData('root') as { user?: PagesUser | null } | undefined;
  const params = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const [collapsed, setCollapsed] = useLocalStorageState('classmoji-pages-sidebar-collapsed', {
    defaultValue: false,
  });
  const [mobileOpen, setMobileOpen] = useState(false);

  // Being inside a frame is the durable fact of an embedded session; `isEmbedded`
  // is only per-request (`?embed=true`) and a bare in-frame link drops it. Treat
  // any framed document as embedded so a param-less landing never commits the
  // full PagesLayout chrome into the drawer. Lazy initializer (not inline) so the
  // server render — where `window` is undefined — resolves to false consistently.
  const [framed] = useState(() => typeof window !== 'undefined' && window.self !== window.top);

  // The parent origin, held sticky across a bare pass. A bare (no-`embed`)
  // navigation makes the loader resolve `embedParentOrigin` to null; without a
  // sticky copy the nav/Esc bridges would fall silent mid-session. Written on
  // every render that carries a real origin, read from `.current` at post time.
  const parentOriginRef = useRef(embedParentOrigin);
  if (embedParentOrigin) parentOriginRef.current = embedParentOrigin;

  const canEdit = !!(membership && ['OWNER', 'TEACHER'].includes(membership.role));
  const currentPageId = params.pageId;
  // The Lexicon page (`/:classroomSlug/lexicon`) is a child of this layout too.
  const onLexicon = useMatch(`/:classroomSlug/${LEXICON_SEGMENT}`) !== null;

  // The webapp page this tab was opened from (`?from=`, added by the webapp's
  // links; see utils/cameFrom.ts). Kept per tab in sessionStorage so it outlives
  // moving between pages here, then dropped from the address bar. The class
  // name goes back there; without one, to the class dashboard. Members only.
  const [cameFrom, setCameFrom] = useState<string | null>(null);
  useEffect(() => {
    if (isEmbedded || framed || typeof window === 'undefined') return;
    const key = cameFromStorageKey(classroom.slug);
    const url = new URL(window.location.href);
    const fromParam = cameFromPath(url.searchParams.get(CAME_FROM_PARAM), classroom.slug);
    let stored: string | null = null;
    try {
      if (fromParam) window.sessionStorage.setItem(key, fromParam);
      stored = cameFromPath(window.sessionStorage.getItem(key), classroom.slug);
    } catch {
      stored = fromParam; // storage blocked: still honour this landing's value
    }
    setCameFrom(stored);
    if (url.searchParams.has(CAME_FROM_PARAM)) {
      url.searchParams.delete(CAME_FROM_PARAM);
      window.history.replaceState(
        window.history.state,
        '',
        `${url.pathname}${url.search}${url.hash}`
      );
    }
  }, [classroom.slug, isEmbedded, framed]);
  const classLinkUrl = classHomeUrl && cameFrom ? `${webappUrl}${cameFrom}` : classHomeUrl;

  // Keyboard shortcut: Cmd/Ctrl+B to toggle sidebar
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'b') {
        e.preventDefault();
        setCollapsed(prev => !prev);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [setCollapsed]);

  /* ---- Embed bridge (see ./embedBridge.ts) ------------------------------ */

  // Keep the URL honest for reload/share after a bare in-frame landing.
  //
  // The render guard below already keeps a framed document chrome-less whatever
  // the URL says, so this no longer needs to force a loader pass — it just
  // rewrites the address bar to carry `embed=true` (a `replaceState`, not a
  // `navigate`, so there is no second loader run and no doubled GitHub read).
  // `theme`/`parentOrigin` ride along untouched via `new URL(href)`. Guarded on
  // already-embedded, so it runs at most once per navigation and cannot loop.
  useEffect(() => {
    if (typeof window === 'undefined' || window.self === window.top) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('embed') === 'true') return;
    url.searchParams.set('embed', 'true');
    window.history.replaceState(null, '', `${url.pathname}${url.search}`);
  }, [location.key]);

  // Marks a framed document, so its scrollbar can match the webapp's (the CSS is
  // `:root[data-embedded]` in tailwind.css). The standalone app keeps its own.
  useEffect(() => {
    if (typeof document === 'undefined' || (!isEmbedded && !framed)) return;
    document.documentElement.dataset.embedded = 'true';
    return () => {
      delete document.documentElement.dataset.embedded;
    };
  }, [isEmbedded, framed]);

  const coverHost = new URLSearchParams(location.search).get('coverHost') === 'true';
  // The host draws the cover (`coverHost`): this document is transparent, so the
  // host's glass-to-solid card shows through (tailwind.css).
  useEffect(() => {
    if (typeof document === 'undefined' || !coverHost) return;
    document.documentElement.dataset.coverHost = 'true';
    return () => {
      delete document.documentElement.dataset.coverHost;
    };
  }, [coverHost]);

  // The host sizes its iframe to this document's content instead of giving it
  // a fixed viewport and an internal scrollbar (`autoHeight`): cancels the
  // `data-embedded` scroll styling (tailwind.css) so the document grows to its
  // true content height, which is what gets reported below.
  const autoHeight = new URLSearchParams(location.search).get('autoHeight') === 'true';
  useEffect(() => {
    if (typeof document === 'undefined' || !autoHeight) return;
    document.documentElement.dataset.autoHeight = 'true';
    return () => {
      delete document.documentElement.dataset.autoHeight;
    };
  }, [autoHeight]);

  // Tell the host how tall this document's content actually is, so its card
  // can grow to fit it (its own window then scrolls, same as its other large
  // cards) instead of clipping the editor to a fixed viewport. Posted on every
  // layout change the body goes through — content loading, an image arriving,
  // a save that adds or removes blocks — never only once at mount.
  //
  // A `ResizeObserver` on `document.body` alone misses one case: a toast
  // (`react-toastify`'s container is `position: fixed`/`absolute` here, see
  // tailwind.css) extends `documentElement.scrollHeight` — the value this
  // posts — without changing `document.body`'s own box, since out-of-flow
  // content doesn't enlarge its ancestor's rendered size. The observer never
  // fires for it either arriving or (more visibly) leaving, so once a toast
  // has shown, the host is left holding its taller height forever, shown as
  // dead space below the real content once the toast is gone. A
  // `MutationObserver` on the same subtree (coarser, but it does not depend
  // on which CSS position a future overlay happens to use) catches a toast's
  // insertion and removal as the DOM changes they are, alongside the
  // `ResizeObserver` for ordinary in-flow layout changes.
  useEffect(() => {
    const parentOrigin = parentOriginRef.current;
    if (!autoHeight || !parentOrigin || typeof window === 'undefined') return;
    if (window.parent === window) return;
    let frame = 0;
    const post = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        window.parent.postMessage(
          buildHeightMessage({
            classroomSlug: classroom.slug,
            height: document.documentElement.scrollHeight,
          }),
          parentOrigin
        );
      });
    };
    post();
    const resizeObserver = new ResizeObserver(post);
    resizeObserver.observe(document.body);
    const mutationObserver = new MutationObserver(post);
    mutationObserver.observe(document.body, { childList: true, subtree: true, attributes: true });
    window.addEventListener('load', post);
    return () => {
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener('load', post);
    };
  }, [autoHeight, classroom.slug]);

  // The host's answer to the above: where its own scrolling currently puts
  // this (tall) document's box in the browser's viewport. Published as CSS
  // variables (`publishViewportSlice`), not state — see embedViewport.ts —
  // so a floating control here (the comments toolbar, the toast container)
  // sits where the user is actually looking without a React re-render on
  // every scroll tick.
  useEffect(() => {
    if (!autoHeight || typeof window === 'undefined') return;
    if (window.parent === window) return;
    const handleMessage = (event: MessageEvent) => {
      const parentOrigin = parentOriginRef.current;
      if (!parentOrigin || event.origin !== parentOrigin) return;
      if (event.source !== window.parent) return;
      const parsed = parseViewportMessage(event.data, classroom.slug);
      if (!parsed) return;
      publishViewportSlice(parsed);
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [autoHeight, classroom.slug]);

  // Tell the host which page is on screen — on mount and after every in-frame
  // navigation — so its header title and ↗ target track the reader. Reads the
  // sticky origin from the ref so a bare pass (loader origin momentarily null)
  // cannot silence the bridge mid-session.
  useEffect(() => {
    const parentOrigin = parentOriginRef.current;
    if (!parentOrigin || typeof window === 'undefined') return;
    if (window.parent === window) return;
    const page = pages.find(p => p.id === currentPageId);
    if (!page) return;
    window.parent.postMessage(
      buildNavMessage({ classroomSlug: classroom.slug, page }),
      parentOrigin
    );
  }, [currentPageId, pages, classroom.slug]);

  // The same for the Lexicon page, which is no page: its own message, so a
  // host that follows page ids never follows one that does not exist.
  useEffect(() => {
    const parentOrigin = parentOriginRef.current;
    if (!onLexicon || !parentOrigin || typeof window === 'undefined') return;
    if (window.parent === window) return;
    window.parent.postMessage(
      buildLexiconNavMessage({ classroomSlug: classroom.slug }),
      parentOrigin
    );
  }, [onLexicon, classroom.slug]);

  // Escape belongs to the host's drawer, but focus is in this document, so the
  // keydown never reaches it. Forward the intent rather than acting on it —
  // UNLESS something in this document already handled the Escape. In the peek
  // drawer a staff user's page is still editable, and BlockNote calls
  // preventDefault on every Escape it consumes (closing a menu, blurring). Left
  // unchecked, that Escape would close the whole drawer and discard typed edits.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.parent === window) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented) return;
      const parentOrigin = parentOriginRef.current;
      if (!parentOrigin) return;
      window.parent.postMessage({ type: PAGE_ESC_MESSAGE }, parentOrigin);
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, []);

  // Resolve the authored page-directory hub. NavGridStatic deliberately emits
  // `href="#"` + data-page-id and leaves the real URL to its consumer; without
  // this the hub is dead inside the reader, and the hub IS the navigation.
  // Gated on `isEmbedded || framed` to match the render guard — a framed-but-
  // bare pass still renders the chrome-less hub, so its links must resolve too.
  // Passing the live search shares embed/parentOrigin/theme forwarding with the
  // pageLink block (see buildEmbeddedPageHref).
  useEffect(() => {
    if ((!isEmbedded && !framed) || typeof document === 'undefined') return;
    const handleClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element | null)?.closest?.('a[data-page-id]');
      const href = resolveNavGridHref(
        anchor as Element | null,
        classroom.slug,
        window.location.search
      );
      if (!href) return;
      event.preventDefault();
      navigate(href);
    };
    document.addEventListener('click', handleClick);
    return () => document.removeEventListener('click', handleClick);
  }, [isEmbedded, framed, classroom.slug, navigate]);

  // If embedded (or merely framed — a bare in-frame landing), render without
  // sidebar so the editor chrome never pops into the host's drawer.
  if (isEmbedded || framed) {
    return (
      <div className="h-full w-full">
        <Outlet
          context={{
            classroom,
            userRole: membership?.role,
            canEdit,
            pages,
            isEmbedded,
            // Set when the host draws the page's cover itself, and who to tell.
            coverHost: coverHost ? { parentOrigin: parentOriginRef.current } : null,
            // Whether the embedded controls should track the live viewport
            // CSS variables (`embedViewport.ts`) instead of plain
            // `position: fixed`. The variables themselves may still be unset
            // for a moment (the host's first report is still in flight) —
            // each consumer's own CSS fallback covers that gap.
            viewportTracking: autoHeight,
            // The one origin this document may postMessage to (already
            // validated against WEBAPP_URL above — never the raw query
            // param), for a descendant that needs to ask the host to do
            // something only it can (scroll to a spot in this document: see
            // `buildScrollMessage`, embedBridge.ts). Null whenever this
            // document is not actually embedded, or has no host to ask.
            embedParentOrigin: parentOriginRef.current,
          }}
        />
      </div>
    );
  }

  return (
    <PagesLayout
      collapsed={collapsed}
      topBar={
        <TopBar
          classroom={classroom}
          webappUrl={webappUrl}
          classHomeUrl={classLinkUrl}
          user={rootData?.user ?? null}
          onMenuClick={() => setMobileOpen(true)}
        />
      }
      sidebar={
        <PagesSidebar
          pages={pages}
          classroom={classroom}
          currentPageId={currentPageId}
          canEdit={canEdit}
          collapsed={collapsed}
          onToggleCollapse={() => setCollapsed(!collapsed)}
          mobileOpen={mobileOpen}
          onMobileClose={() => setMobileOpen(false)}
          lexicon={lexicon}
          lexiconActive={onLexicon}
        />
      }
    >
      <Outlet context={{ classroom, userRole: membership?.role, canEdit, pages, isEmbedded }} />
      {/* Ask Moji: here, in the layout, so moving between pages keeps the panel
          (and a running answer) alive. Never in the embedded branch above:
          the webapp shows its own panel around its reader. */}
      {askMojiEnabled && askMojiOrigin && (
        <AskMojiHost
          webappOrigin={askMojiOrigin}
          classroomSlug={classroom.slug}
          viewing={pageViewing(currentPageId)}
          title={pageTitle(currentPageId, pages)}
          launcherClassName={`askmoji-launcher-floating ${collapsed ? 'askmoji-launcher-sidebar-collapsed' : ''}`}
          launcherHidden={mobileOpen}
        />
      )}
    </PagesLayout>
  );
};

export default ClassroomLayout;

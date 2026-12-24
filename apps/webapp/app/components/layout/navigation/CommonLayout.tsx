import { Avatar, Tooltip } from 'antd';
import { gitContextFor, gitWeb } from '~/utils/gitWeb';
import { Link, useParams, useLocation, useRouteLoaderData } from 'react-router';
import { createContext, useCallback, useEffect, useRef, useState } from 'react';
import { IconMenu2 } from '@tabler/icons-react';
import { IconApple } from '~/components/ui/display/tablerIcons';
import useLocalStorageState from 'use-local-storage-state';
import { Logo, Pill } from '@classmoji/ui-components';
import { RequireRole, RecentViewers } from '~/components';
import { useRoleSettings, useSubscription, useRole, useDarkMode } from '~/hooks';
import { routes, routeCategories, DEMO_ORG_ID, getThemeByKey } from '~/constants';
import OrgSelect from './OrgSelect';
import useStore from '~/store';
import {
  ViewAsMenu,
  viewAsRowsFor,
  type ViewAsMembership,
} from '~/components/features/classroom/ViewAsMenu';
import tokenImage from '~/assets/images/token.png';
import githubLogo from '~/assets/images/github_logo.svg';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import ProfileDropdown from '../../features/profile/ProfileDropdown';
import { LaunchAccountBar } from '../../features/profile/LaunchAccount';
import SupportModal from '../../features/support/SupportModal';
import { FeedbackLaunchBanner } from '../../features/feedback/FeedbackLaunchBanner';
import { LockedBanner } from '~/components/features/classroom/LockedBanner';
import { studentViewNoteText } from '@classmoji/utils/lti-notices';
import ImportProgressBanner, {
  type ImportProgressBannerProps,
} from '../../features/import/ImportProgressBanner';
import InstallAppBanner from '../../features/InstallAppBanner';
import type { loader as rootLoader } from '~/root';
import { usePagesFromParam } from '~/components/features/pages/usePagesFromParam';
import { navFromItem } from '~/utils/navFrom';
import {
  frameResizeTarget,
  startCanvasFrameFit,
  type CanvasFrameFit,
} from '@classmoji/utils/lti-frame-resize';
import { ReaderNavigatedContext, scrollReaderTopIntoView } from './readerNavigation';
import { isPlaceholderAvatar, studentsWithoutGit } from '@classmoji/utils';

/**
 * What a classroom whose students need no git account has no use for:
 * repositories and their grading queue. Teams stay (Classmoji rows only).
 */
const NO_REPO_HIDDEN_LINKS = ['/repos', '/grading'];

interface Viewer {
  user: { id: string; name?: string | null; login?: string | null; avatar_url?: string | null };
  lastViewedAt: string | Date;
  role?: string | null;
}

interface NavItem {
  link: string;
  label: string;
  icon: React.ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  roles: string[];
  isProTier?: boolean;
}

interface NavVisibility {
  showModules?: boolean;
  showPages?: boolean;
  /** Whether the class has any modules; hides the empty Modules tab from non-owners. */
  hasModules?: boolean;
  /** Whether the class has any published page; hides the empty Pages tab likewise. */
  hasPages?: boolean;
  /** Whether the class has any published assignment; hides the student Assignments tab. */
  hasAssignments?: boolean;
  /** Whether a repository is handed out without an assignment; else students get no Repositories tab. */
  hasStandaloneRepos?: boolean;
}

/**
 * The classroom's recent viewers for the page on screen, for a route that draws
 * them itself (the page editor window puts them inside its header panel). The
 * layout skips its own top-right row on that route.
 */
export const RecentViewersContext = createContext<{
  viewers: Viewer[];
  groupByRole: boolean;
} | null>(null);

/** A page's editor window: `/admin|teacher/:class/pages/:id`. */
export const isPageEditorPath = (pathname: string) =>
  /^\/(admin|teacher)\/[^/]+\/pages\/(?!new$)[^/]+$/.test(pathname);

interface CommonLayoutProps {
  children: React.ReactNode;
  recentViewers?: Viewer[];
  groupViewersByRole?: boolean;
  pagesUrl?: string;
  /**
   * Student-nav visibility, passed fresh from the layout loader. Preferred over
   * the Zustand store so the sidebar reflects a settings change on the next
   * navigation/revalidation rather than depending on the root-loader→store sync.
   */
  navVisibility?: NavVisibility;
  /**
   * A background classroom import worth showing progress for, from the layout
   * loader. Only the ADMIN layout passes this: the progress endpoint the banner
   * polls is admin-gated, so rendering it for an assistant would just 403 every
   * two seconds.
   */
  importBanner?: ImportProgressBannerProps | null;
  /**
   * A classroom with no Github App installation, from the admin layout
   * loader — OWNER only (the only role that can install it), never shown
   * under /teacher or /assistant since only the admin layout passes it.
   * Moved here from admin.$class.dashboard's own render so it shows above
   * the avatar row, matching where `LockedBanner`/`ImportProgressBanner`
   * already sit, and on every /admin page, not just the dashboard.
   */
  installBanner?: { orgLogin: string; githubAppName?: string } | null;
  /**
   * Whether the classroom is on Pro, from the layout loader — the /teacher and
   * /assistant layouts pass it. When given it decides the Pro-only nav entries
   * outright; the store's subscription is only the fallback for layouts that
   * pass nothing (the admin layout, whose owner can read the subscription).
   * The store is not usable for the others: its fetch is OWNER-only, so for a
   * teacher or assistant it holds no tier.
   */
  isPro?: boolean;
  /**
   * A launch session of an embedded course link (the confined session's
   * `embedded`), in the LMS's frame or in its own tab: no class picker,
   * account menu, recent viewers or "View as", and no class navigation unless
   * `launchNav`; a line naming the account, with "This isn't my account" for
   * a regular one, sits above the page.
   */
  embedded?: boolean;
  /**
   * With `embedded`: the launch opened the whole class (the confined
   * session's `wholeClass`), so the class's own navigation stays (the
   * sidebar, and the menu button on a phone), without the class picker, the
   * account row or Help & Feedback.
   */
  launchNav?: boolean;
}

const CommonLayout = ({
  children,
  recentViewers = [],
  groupViewersByRole = false,
  pagesUrl = 'http://localhost:7100',
  navVisibility,
  importBanner = null,
  installBanner = null,
  isPro,
  embedded = false,
  launchNav = false,
}: CommonLayoutProps) => {
  // A launch of one item of an embedded course link: the page alone, with no
  // class navigation.
  const bare = embedded && !launchNav;
  const [collapsed, setCollapsed] = useLocalStorageState('classmoji-collapsed', {
    defaultValue: false,
  });
  const [mobileOpen, setMobileOpen] = useState(false);
  const [supportOpen, setSupportOpen] = useState(false);
  const { classroom } = useStore();
  const noRepos = studentsWithoutGit(classroom);
  const params = useParams();

  const location = useLocation();
  const studentViewNote = studentViewNoteText(location.search);

  // Links into the pages app carry the page the reader is on, so its top bar
  // can bring them back here.
  usePagesFromParam(pagesUrl);
  const { pathname } = location;
  // A page reachable from more than one nav section (the assignment page
  // from Modules, the flat Assignments list, Grading, Repositories, or
  // Calendar) names which one it was linked from; when present, that section
  // lights up instead of whichever this URL's own pathname happens to match.
  const navFrom = navFromItem(location.search);

  // The page content scrolls inside an inner overflow-auto div, so the
  // window-level <ScrollRestoration/> never resets it and scroll positions
  // bled across nav sections. Reset whenever the section (/role/class/section)
  // changes; deeper segments (nested modals/drawers over a list) keep scroll.
  const contentScrollRef = useRef<HTMLDivElement>(null);
  const sectionKey = pathname.split('/').slice(0, 4).join('/');
  useEffect(() => {
    contentScrollRef.current?.scrollTo({ top: 0 });
  }, [sectionKey]);

  const { role } = useRole();
  const roleSettings = useRoleSettings();
  // The role's path prefix. The store sets the role only once mounted; a
  // launch's embedded layout is only ever the student one, so its links are
  // right from the server render on.
  const rolePath = embedded ? '/student' : roleSettings?.path;
  const rootData = useRouteLoaderData<typeof rootLoader>('root');
  const { user, memberships = [], quizzesAvailable = false } = rootData ?? {};
  // A Canvas launch (`frameResize`: the origins its server trusts for that
  // launch): when the window is framed, the frame is fitted to Canvas's
  // window, so Classmoji scrolls inside it. The markup is the same framed or
  // not; only the messages depend on it.
  const frameResize =
    embedded && rootData && 'frameResize' in rootData && Array.isArray(rootData.frameResize)
      ? (rootData.frameResize as string[])
      : null;
  const frameResizeKey = frameResize && frameResize.length > 0 ? frameResize.join(' ') : '';
  const frameFitRef = useRef<CanvasFrameFit | null>(null);
  useEffect(() => {
    if (!frameResizeKey || window.parent === window) return;
    const target = frameResizeTarget(window, frameResizeKey.split(' '));
    if (!target) return;
    const fit = startCanvasFrameFit(window, target);
    frameFitRef.current = fit;
    return () => {
      fit.stop();
      if (frameFitRef.current === fit) frameFitRef.current = null;
    };
  }, [frameResizeKey]);
  // An in-app navigation fits the frame again and brings its top into view.
  const firstPathRef = useRef(true);
  useEffect(() => {
    if (firstPathRef.current) {
      firstPathRef.current = false;
      return;
    }
    frameFitRef.current?.navigated();
  }, [pathname]);
  // A navigation inside an embedded reader's frame (`useReaderNavigated`):
  // the reader's top comes into view in the scroll box (a reader drawn over
  // it, the peek drawer, is not in it), and Canvas's page to the frame's top.
  const readerNavigated = useCallback((top: HTMLElement | null) => {
    const box = contentScrollRef.current;
    if (box && top && box.contains(top)) scrollReaderTopIntoView(box, top);
    frameFitRef.current?.navigated();
  }, []);
  // The roles this person holds in this class ("View as").
  const viewAsRows = viewAsRowsFor(memberships as ViewAsMembership[], classroom?.id);
  // The root loader's `askMojiAvailable` for this classroom (for a
  // member). The insights entry follows it, like the sidebar button.
  const askMojiAvailable = rootData?.askMoji?.available === true;
  const { isProTier: storeIsProTier } = useSubscription();
  const isProTier = isPro ?? storeIsProTier;
  const { tokenBalance } = useStore();
  const askMojiEnabled = useStore(s => s.askMojiEnabled);
  const isAskMojiOpen = useStore(s => s.isAskMojiOpen);
  const askMojiActive = useStore(s => s.askMojiActive);
  const setAskMojiOpen = useStore(s => s.setAskMojiOpen);
  // A route that hides Ask Moji (a live quiz attempt) hides its button too.
  const askMojiHidden = useStore(s => s.askMojiHideCount > 0);
  const { isDarkMode, background: tweaksBackground } = useDarkMode();

  // Effective student-nav visibility: prefer the fresh value from the layout
  // loader (navVisibility), fall back to the store. Defaults match the schema
  // (modules and pages both on).
  const storeSettings = classroom?.settings as
    | { show_modules?: boolean; show_pages?: boolean }
    | undefined;
  const showModules = navVisibility?.showModules ?? storeSettings?.show_modules ?? true;
  const showPages = navVisibility?.showPages ?? storeSettings?.show_pages ?? true;
  // Hide the Modules tab from non-owners when the class has no modules, so profs
  // who never use the feature don't show students an empty tab. Defaults true
  // when unknown (store fallback / pre-loader render) to avoid hiding wrongly.
  const hasModules = navVisibility?.hasModules ?? true;
  // Same treatment for the single Pages entry. It replaced the per-page group,
  // so on a class with nothing published it would otherwise be a nav item that
  // opens an empty reader.
  const hasPages = navVisibility?.hasPages ?? true;
  // And for Assignments (a student-only entry): no published assignment, no tab.
  const hasAssignments = navVisibility?.hasAssignments ?? true;
  const hasStandaloneRepos = navVisibility?.hasStandaloneRepos ?? true;

  const themeColors = getThemeByKey(classroom?.settings?.theme);
  const themeBackground = isDarkMode ? themeColors.darkBackground : themeColors.background;
  // When a non-default personal background preset is picked, let the preset's
  // paper/sidebar CSS vars drive the shell so the choice is visible.
  const tweaksBgActive = tweaksBackground !== 'default';

  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'b') {
        e.preventDefault();
        setCollapsed(!collapsed);
      }
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, [collapsed, setCollapsed]);

  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  // Ask Moji takes the whole screen on a phone: the off-canvas sidebar closes for it.
  useEffect(() => {
    if (isAskMojiOpen) setMobileOpen(false);
  }, [isAskMojiOpen]);

  const siderWidth = collapsed ? 64 : 240;

  const TokenSection = () => (
    <div className="flex items-center justify-between gap-2 px-1">
      <span className="text-sm font-medium text-ink-2">Extension Tokens</span>
      <div className="flex items-center gap-1.5">
        <img src={tokenImage} alt="token" className="h-4 w-4" />
        <span className="text-sm font-semibold text-ink-0">{tokenBalance}</span>
      </div>
    </div>
  );

  const renderNavItem = (item: NavItem, key: string) => {
    const to = `${rolePath}/${params.class}${item.link}`;
    // Anchored to a whole path SEGMENT: a bare `includes('/staff')` also matches
    // a classroom whose slug starts with "staff", which would light up the wrong
    // nav entry on every page of that class. Deeper paths still count as active
    // (`/staff/ada` is the staff screen), which is why the trailing slash is a
    // match too.
    const onSegment = pathname.includes(`${item.link}/`) || pathname.endsWith(item.link);
    // `navFrom` always wins when set: it is the one signal that actually
    // knows which section a multi-entry-point page was reached from, where
    // the URL itself only ever matches its own section.
    const active = navFrom
      ? item.link === navFrom.link
      : (onSegment && !pathname.includes('settings')) ||
        (item.link.includes('setting') && pathname.includes('settings'));

    const isDemoClassroom = Number(classroom?.id) === DEMO_ORG_ID;

    // Support has no page of its own — it opens a modal with the ways to reach
    // us (community, bug report, email), so it renders as a button, not a Link.
    if (item.link === '/support') {
      return (
        <RequireRole roles={item.roles} key={key}>
          <button
            type="button"
            onClick={() => setSupportOpen(true)}
            className={`group flex items-center gap-2.5 rounded-md transition-colors duration-150 w-[calc(100%-12px)] ${
              collapsed ? 'justify-center p-2 mx-1.5' : 'px-2 py-1.5 mx-1.5 text-left'
            } hover:bg-sidebar-hover`}
            style={{ color: 'var(--ink-1)' }}
          >
            {collapsed ? (
              <Tooltip title={item.label} placement="right">
                <item.icon size={20} strokeWidth={1.75} />
              </Tooltip>
            ) : (
              <>
                <item.icon size={20} strokeWidth={1.75} className="shrink-0" />
                <span className="flex-1">{item.label}</span>
              </>
            )}
          </button>
        </RequireRole>
      );
    }

    if (item.isProTier && !isProTier && isDemoClassroom === false) return null;
    if (item.link === '/quizzes' && !isProTier && isDemoClassroom === false) return null;
    if (item.link === '/quizzes' && classroom?.settings?.quizzes_enabled === false) return null;
    if (item.link === '/quizzes' && !quizzesAvailable) return null;

    // Hide slides if disabled in classroom settings
    if (item.link === '/slides' && classroom?.settings?.slides_enabled === false) return null;
    // Students find decks inside their modules; the flat list is only for a
    // class that has no modules to hold them.
    if (item.link === '/slides' && role === 'STUDENT' && hasModules) return null;

    // Student navigation visibility toggles. OWNER always sees these to manage
    // them; students/assistants only when the instructor enables them. Modules
    // also hides when the class has none, so the tab never shows up empty.
    if (item.link === '/modules' && role !== 'OWNER' && (!showModules || !hasModules)) return null;
    // `show_pages` gates the one Pages entry.
    if (item.link === '/pages' && role !== 'OWNER' && (!showPages || !hasPages)) return null;
    if (item.link === '/assignments' && role === 'STUDENT' && !hasAssignments) return null;
    // A student's repositories are on their assignments; the list is only for
    // one handed out without an assignment.
    if (item.link === '/repos' && role === 'STUDENT' && !hasStandaloneRepos) return null;
    if (item.link === '/ask-moji' && !askMojiAvailable) return null;
    if (noRepos && NO_REPO_HIDDEN_LINKS.includes(item.link)) return null;

    // Gitlab calls repositories projects.
    const displayLabel =
      item.link === '/repos' ? gitWeb(gitContextFor(classroom)).terms.Repos : item.label;

    return (
      <RequireRole roles={item.roles} key={key}>
        <Link
          to={to}
          prefetch={item.label === 'Dashboard' ? 'render' : 'intent'}
          className={`
            group flex items-center gap-2.5 rounded-md transition-colors duration-150
            ${collapsed ? 'justify-center p-2 mx-1.5' : 'px-2 py-1.5 mx-1.5'}
            ${active ? '' : 'hover:bg-sidebar-hover'}
          `}
          style={{
            color: active ? 'var(--ink-0)' : 'var(--ink-1)',
            ...(active ? { backgroundColor: 'var(--accent-soft)' } : {}),
          }}
          data-active={active || undefined}
          data-tour-nav={item.link}
        >
          {collapsed ? (
            <Tooltip title={displayLabel} placement="right">
              <div className="flex flex-col items-center">
                <item.icon size={20} strokeWidth={1.75} />
                {isDemoClassroom && item.isProTier && (
                  <span className="text-xs text-amber-600 dark:text-amber-400 mt-0.5">Pro</span>
                )}
              </div>
            </Tooltip>
          ) : (
            <>
              <item.icon size={20} strokeWidth={1.75} className="shrink-0" />
              <span className="flex-1">{displayLabel}</span>
              {isDemoClassroom && item.isProTier && <Pill hue="orchid">Pro</Pill>}
            </>
          )}
        </Link>
      </RequireRole>
    );
  };

  // Helper to check if user has access to a route item
  const hasAccessToItem = (item: NavItem) => {
    if (!item) return false;
    if (!item.roles || !role || !item.roles.includes(role)) return false;

    const isDemoClassroom = Number(classroom?.id) === DEMO_ORG_ID;
    if (item.isProTier && !isProTier && !isDemoClassroom) return false;
    if (item.link === '/quizzes' && !isProTier && !isDemoClassroom) return false;
    if (item.link === '/quizzes' && classroom?.settings?.quizzes_enabled === false) return false;
    if (item.link === '/quizzes' && !quizzesAvailable) return false;
    if (item.link === '/slides' && classroom?.settings?.slides_enabled === false) return false;
    if (item.link === '/slides' && role === 'STUDENT' && hasModules) return false;

    // Student navigation visibility toggles (OWNER always retains access).
    if (item.link === '/modules' && role !== 'OWNER' && (!showModules || !hasModules)) return false;
    if (item.link === '/pages' && role !== 'OWNER' && (!showPages || !hasPages)) return false;
    if (item.link === '/assignments' && role === 'STUDENT' && !hasAssignments) return false;
    if (item.link === '/repos' && role === 'STUDENT' && !hasStandaloneRepos) return false;
    if (item.link === '/ask-moji' && !askMojiAvailable) return false;
    // Its links lead out of the class, which a launch session cannot open.
    if (item.link === '/support' && embedded) return false;
    if (noRepos && NO_REPO_HIDDEN_LINKS.includes(item.link)) return false;

    return true;
  };

  const renderAskMoji = () => {
    if (!askMojiEnabled || askMojiHidden) return null;

    const baseClasses = `group flex items-center gap-2.5 rounded-md transition-colors duration-150 ${
      collapsed
        ? 'justify-center p-2 mx-1.5 w-[calc(100%-12px)]'
        : 'px-2 py-1.5 mx-1.5 w-[calc(100%-12px)] text-left'
    } ${isAskMojiOpen ? '' : 'hover:bg-sidebar-hover'}`;

    return (
      <button
        key="ask-moji"
        type="button"
        data-askmoji-trigger
        aria-expanded={isAskMojiOpen}
        onClick={() => setAskMojiOpen(!isAskMojiOpen)}
        className={baseClasses}
        style={{
          color: isAskMojiOpen ? 'var(--ink-0)' : 'var(--ink-1)',
          ...(isAskMojiOpen ? { backgroundColor: 'var(--nav-hover)' } : {}),
        }}
      >
        {collapsed ? (
          <Tooltip title="Ask Moji" placement="right">
            <div className="relative">
              <IconApple size={20} strokeWidth={1.75} />
              {askMojiActive && (
                <span
                  className="absolute -right-1 -top-1 rounded-full"
                  style={{ width: 6, height: 6, background: '#5DCAA5' }}
                />
              )}
            </div>
          </Tooltip>
        ) : (
          <>
            <IconApple size={20} strokeWidth={1.75} className="shrink-0" />
            <div className="flex-1 flex flex-col text-left leading-tight">
              <span className="flex items-center gap-1.5">
                Ask Moji
                {askMojiActive && (
                  <span
                    className="rounded-full"
                    style={{ width: 5, height: 5, background: '#5DCAA5' }}
                  />
                )}
              </span>
              <span className="text-xs text-ink-4">Course Assistant</span>
            </div>
          </>
        )}
      </button>
    );
  };

  const tabs = [
    // Dashboard (uncategorized)
    renderNavItem(routes.dashboard, 'dashboard'),

    // Calendar (directly under dashboard)
    renderNavItem(routes.calendar, 'calendar'),

    // Ask Moji — course assistant trigger (rendered when classroom enables it)
    renderAskMoji(),

    // Render categorized sections
    ...Object.entries(routeCategories).map(([categoryKey, category]) => {
      // First filter to only items the user has access to
      const accessibleItems = category.items
        .map(routeKey => (routes as Record<string, (typeof routes)[keyof typeof routes]>)[routeKey])
        .filter(hasAccessToItem);

      // If no accessible items, don't render the category at all
      if (accessibleItems.length === 0) return null;

      const categoryItems = accessibleItems.map((item, index) =>
        renderNavItem(item, `${categoryKey}-${index}`)
      );

      // Expanded nav groups each category under a small muted label (no
      // full-width rule); collapsed (icon-only) mode has no room for a
      // label, so the extra top spacing alone carries the grouping. Every
      // role gets the same treatment — a student's list used to skip this
      // (it reads short enough as one flat list), but that read parity with
      // owner/assistant's own section headers instead.
      return (
        <div key={categoryKey} className={collapsed ? 'pt-3' : 'pt-5'}>
          {!collapsed && (
            <div className="px-3.5 mb-1 text-[11px] font-semibold uppercase tracking-wider text-ink-4 select-none">
              {category.label}
            </div>
          )}
          <div className="space-y-0.5">{categoryItems}</div>
        </div>
      );
    }),

    // (Pages used to hang here as one nav entry per page. It is a single
    // "Pages" item in CONTENT now — see routeCategories.content.)
  ];

  const showViewers =
    !embedded &&
    recentViewers?.length >= 2 &&
    !pathname.endsWith('/assignments') &&
    !isPageEditorPath(pathname) &&
    !pathname.includes('/grading');
  const showViewAs = !embedded && viewAsRows.length >= 2 && !isPageEditorPath(pathname);

  return (
    <div
      className="flex h-screen p-2"
      style={{
        backgroundColor: tweaksBgActive ? 'var(--paper)' : themeBackground,
      }}
    >
      {/* Floating Sidebar (none when an LMS frames one item) */}
      {!bare && (
        <div
          data-cm-sidebar
          className={`fixed top-0 left-0 bottom-0 lg:top-7 lg:left-5 lg:bottom-7 ${
            tweaksBgActive ? '' : 'bg-sidebar'
          } rounded-none lg:rounded-2xl ring-1 ring-line z-30 transition-transform duration-300 ease-in-out flex flex-col overflow-hidden lg:translate-x-0 ${
            mobileOpen ? 'translate-x-0' : '-translate-x-[110%]'
          }`}
          style={{
            width: siderWidth,
            ...(tweaksBgActive ? { backgroundColor: 'var(--sidebar)' } : {}),
          }}
        >
          {/* Sidebar Header — Logo + collapse toggle */}
          <div
            className={`flex items-center px-4 py-3 shrink-0 ${
              collapsed ? 'flex-col gap-2' : 'justify-between gap-2 h-[53px]'
            }`}
          >
            <Link
              // A launch session opens only its own class: its logo leads to
              // that class's dashboard.
              to={
                embedded && params.class
                  ? `${rolePath}/${params.class}${routes.dashboard.link}`
                  : '/select-organization'
              }
              className="flex items-center text-cm-logo-ink"
            >
              {collapsed ? (
                <Logo size={28} variant="icon" theme="current" />
              ) : (
                <Logo size={28} variant="full" theme="current" />
              )}
            </Link>
            <Tooltip
              title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              placement={collapsed ? 'right' : 'bottom'}
            >
              <button
                type="button"
                onClick={() => setCollapsed(!collapsed)}
                aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                className="hidden lg:inline-flex p-1.5 rounded-md text-ink-3 hover:text-ink-0 hover:bg-sidebar-hover transition-colors"
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <rect x="3" y="3" width="18" height="18" rx="3" />
                  <path d="M9 3L9 21" />
                  {collapsed ? <path d="M15 9L18 12L15 15" /> : <path d="M16 9L13 12L16 15" />}
                </svg>
              </button>
            </Tooltip>
          </div>

          {/* Class selector */}
          {!collapsed && !embedded && memberships.length > 0 && (
            <div className="px-3 pb-3 shrink-0">
              <div className="cm-org-trigger rounded-md border border-line hover:border-line-2 transition-colors">
                <OrgSelect memberships={memberships} />
              </div>
            </div>
          )}

          {/* Token chip (student + pro tier) */}
          {!collapsed && (
            <RequireRole roles={['STUDENT']}>
              <div className="px-3 pb-3 shrink-0">
                <TokenSection />
              </div>
            </RequireRole>
          )}

          {/* Navigation — the bordered class selector above already separates this
            zone, so no top divider here (the footer keeps its divider). */}
          <nav className="flex-1 overflow-y-auto overflow-x-hidden py-0.5 no-scrollbar">
            <div className="space-y-0.5">{tabs}</div>
          </nav>

          {/* Bottom row: profile + GitHub + collapse (a launch of an embedded
              course link names its account above the page instead) */}
          {!embedded && <div className="mx-4 h-px bg-line shrink-0" />}
          {!embedded && (
            <div
              className={`px-2 py-2 shrink-0 flex items-center gap-1 ${collapsed ? 'flex-col' : ''}`}
            >
              <ProfileDropdown placement="topLeft">
                <button
                  type="button"
                  className={`flex items-center gap-2.5 p-1.5 rounded-lg hover:bg-sidebar-hover transition-colors text-left min-w-0 ${collapsed ? 'justify-center' : 'flex-1'}`}
                >
                  <Avatar
                    // The default avatar is Github's mark: someone with no picture
                    // (an email-only account) gets their initial instead.
                    src={isPlaceholderAvatar(user?.avatar_url) ? undefined : user?.avatar_url}
                    size={32}
                    className="bg-pink-100 text-pink-700 dark:bg-pink-900/30 dark:text-pink-300 shrink-0 font-semibold"
                  >
                    {user?.name?.[0]?.toUpperCase() ?? '?'}
                  </Avatar>
                  {!collapsed && (
                    <div className="min-w-0 flex-1">
                      <div className="font-semibold text-sm text-ink-0 truncate leading-tight">
                        {user?.name}
                      </div>
                      {/* Their username on this class's platform (Github or Gitlab). */}
                      {user?.login && (
                        <div className="text-xs text-ink-3 truncate leading-tight">
                          @{user.login}
                        </div>
                      )}
                    </div>
                  )}
                </button>
              </ProfileDropdown>
              {/* A student with no git account is not in the organization. */}
              {classroom?.git_organization?.login &&
                !(noRepos && pathname.startsWith('/student/')) && (
                  <Tooltip title={`View on ${gitWeb(gitContextFor(classroom)).label}`}>
                    <button
                      type="button"
                      className="p-1.5 rounded-lg hover:bg-sidebar-hover transition-colors shrink-0"
                      onClick={() =>
                        window.open(gitWeb(gitContextFor(classroom)).reposIndex(), '_blank')
                      }
                    >
                      {gitWeb(gitContextFor(classroom)).isGitLab ? (
                        <span role="img" aria-label="Gitlab" className="inline-flex">
                          <GitlabLogo size={18} />
                        </span>
                      ) : (
                        <img
                          src={githubLogo}
                          alt="GitHub"
                          className="w-[18px] h-[18px] dark:invert"
                        />
                      )}
                    </button>
                  </Tooltip>
                )}
            </div>
          )}
        </div>
      )}

      {/* Main Content Area */}
      <div
        data-cm-main
        className={`flex-1 flex flex-col transition-all duration-300 ease-in-out min-w-0 ${
          bare ? '' : 'lg:ml-[calc(var(--sider-width)+1.5rem)]'
        }`}
        style={{ '--sider-width': `${siderWidth}px` } as React.CSSProperties}
      >
        {/* Mobile-only hamburger (when sidebar is closed). A launch of an
            embedded course link has it in its account line instead, so
            nothing scrolls under it. */}
        {!embedded && !mobileOpen && (
          <button
            type="button"
            onClick={() => setMobileOpen(true)}
            aria-label="Open menu"
            className="fixed top-[max(0.75rem,env(safe-area-inset-top))] left-[max(0.75rem,env(safe-area-inset-left))] z-40 p-2 lg:hidden"
          >
            <IconMenu2 size={24} className="text-ink-1" strokeWidth={1.75} />
          </button>
        )}

        {/* Content area — bare canvas on dashboard, floating white card elsewhere */}
        <div
          ref={contentScrollRef}
          // overflow-x-hidden: the page itself must never scroll sideways, so a
          // too-wide child (e.g. a dense table) can't push a page header's
          // action buttons off-screen. Wide tables scroll inside their own card
          // via antd's scroll.x; vertical page scroll stays on this container.
          // overscroll-x-none: overflow-x-hidden only stops CSS-level scrolling —
          // a trackpad swipe with any horizontal component (easy to pick up while
          // scrolling down a long page) still reaches the browser as unclaimed
          // horizontal overscroll, which Chrome/Safari read as a swipe-navigate
          // gesture and slide the whole viewport, fixed sidebar included, to show
          // it. This container is what first receives that scroll input, so it's
          // where the chain has to stop.
          className={`flex-1 overflow-y-auto overflow-x-hidden overscroll-x-none relative min-w-0 ${
            pathname.includes('/dashboard') ||
            pathname.includes('/modules') ||
            pathname.includes('/repos') ||
            pathname.includes('/quizzes') ||
            pathname.includes('/calendar') ||
            pathname.includes('/assignments') ||
            pathname.includes('/regrade-requests') ||
            pathname.includes('/settings') ||
            pathname.includes('/students') ||
            // Segment-anchored, unlike its neighbours: '/staff' is short enough
            // to appear inside a classroom slug ('/admin/staffing-101/…'), which
            // would give that whole class the bare canvas.
            pathname.match(/\/staff(\/|$)/) ||
            pathname.includes('/tokens') ||
            pathname.includes('/teams') ||
            pathname.includes('/grading') ||
            pathname.includes('/submissions/') ||
            pathname.match(/\/slides(\/|$)/) ||
            pathname.match(/\/pages(\/|$)/) ||
            // Segment-anchored like its neighbours: the forms list brings its
            // own floating card, so without this it would render card-on-card.
            pathname.match(/\/forms(\/|$)/) ||
            pathname.match(/\/grades(\/|$)/) ||
            // Hand-ins (staff grading and the student's page) bring their own card.
            pathname.match(/\/handins(\/|$)/) ||
            // The Ask Moji insights page brings its own floating card.
            pathname.match(/\/ask-moji(\/|$)/)
              ? ''
              : 'bg-panel rounded-2xl ring-1 ring-line'
          }`}
        >
          {/* A launch of an embedded course link has no account menu: this
              names who is signed in and offers "This isn't my account". It
              scrolls with the page, and when the class navigation shows, the
              phone's menu button sits in it. */}
          {embedded && (
            <div
              data-launch-line
              className={
                launchNav ? 'flex min-h-12 items-center pl-2 lg:min-h-0 lg:pl-0' : undefined
              }
            >
              {launchNav && (
                <button
                  type="button"
                  onClick={() => setMobileOpen(true)}
                  aria-label="Open menu"
                  className="shrink-0 p-2 lg:hidden"
                >
                  <IconMenu2 size={24} className="text-ink-1" strokeWidth={1.75} />
                </button>
              )}
              <div className={launchNav ? 'min-w-0 flex-1' : undefined}>
                <LaunchAccountBar name={user?.name} />
              </div>
            </div>
          )}
          <div
            className={`px-4 ${embedded ? 'pt-4' : 'pt-14 min-h-full'} pb-4 sm:px-6 lg:px-8 lg:pb-6 ${
              // The editor window's header lines up with the top of the left menu.
              isPageEditorPath(pathname) ? 'lg:pt-5' : 'lg:pt-6'
            } ${
              // A page's editor window fills the space under its header, so the
              // card ends at the bottom of the screen and the page itself never
              // scrolls a second time.
              isPageEditorPath(pathname)
                ? // Banners above the page stay over its cover image (fixed, behind
                  // the page's own content: see the editor window route).
                  'flex flex-col [&>*:not(:last-child)]:relative [&>*:not(:last-child)]:z-10'
                : ''
            }`}
          >
            {classroom?.status === 'LOCKED' && role !== 'OWNER' && <LockedBanner />}
            {studentViewNote && (
              <div role="status" className="cm-banner cm-banner-amber mb-3">
                {studentViewNote}
              </div>
            )}
            {!embedded && <FeedbackLaunchBanner />}
            {installBanner && params.class && (
              <InstallAppBanner
                orgLogin={installBanner.orgLogin}
                githubAppName={installBanner.githubAppName}
                classSlug={params.class}
              />
            )}
            {/* Pinned above the page content on every teaching route, because
                the import outlives the page the user started it from. */}
            {importBanner && (
              <ImportProgressBanner
                key={importBanner.job.id}
                job={importBanner.job}
                sourceName={importBanner.sourceName}
              />
            )}
            {/* Recently-viewed: route-specific, so it lives with the content
                (not the left nav). Rendered in-flow at the top-right above the
                page so it never overlaps a page's header action buttons.
                Left off the Assignments list: its own header now has a
                top-right action button of its own. Left off a page editor
                path: its own windowed header already shows viewers. Left off
                the grading tab: its own header shows viewers too. */}
            {(showViewers || showViewAs) && (
              <div className="hidden sm:flex items-center justify-end gap-3 mb-6">
                {showViewers && (
                  <RecentViewers viewers={recentViewers} groupByRole={groupViewersByRole} />
                )}
                {/* "View as" (a class creator's roles and Student view), at the
                    top right like Canvas's Student View button. */}
                {showViewAs && params.class && (
                  <ViewAsMenu rows={viewAsRows} currentRole={role} classSlug={params.class} />
                )}
              </div>
            )}
            <RecentViewersContext.Provider
              value={{ viewers: recentViewers, groupByRole: groupViewersByRole }}
            >
              <ReaderNavigatedContext.Provider value={readerNavigated}>
                {children}
              </ReaderNavigatedContext.Provider>
            </RecentViewersContext.Provider>
          </div>
        </div>
      </div>

      <SupportModal open={supportOpen} onClose={() => setSupportOpen(false)} />

      {/* Mobile Overlay */}
      {!bare && mobileOpen && (
        <button
          className="fixed inset-0 bg-black/50 z-20 lg:hidden"
          onClick={() => setMobileOpen(false)}
          aria-label="Close menu"
        />
      )}
    </div>
  );
};

export default CommonLayout;

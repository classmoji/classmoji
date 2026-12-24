/**
 * One link to one thing an event is linked to — and the ONE place that decides
 * where each kind of thing goes.
 *
 * Three surfaces draw these links: the detail modal's list, the starred line
 * under a month chip, and the chips on a week block. They looked different and
 * were written three times, which is how the modal ended up building a
 * student's GitHub issue URL out of a field the loader does not send, while
 * the month line sent the same student to the repositories page instead. A
 * link that lands somewhere different depending on which grid you clicked it
 * from is worse than either destination on its own.
 *
 * So the destination is answered once, in `resourceDestination`, and the three
 * surfaces are three sets of classes over it.
 *
 * Every variant is a SIBLING of the event's button, never inside it: an anchor
 * nested in a button is not something a browser can render. Each one also stops
 * `pointerdown`, `mousedown` and `click` from travelling, so clicking a link
 * neither starts a drag (dnd-kit's PointerSensor listens on an ancestor in the
 * staff calendar, and a 3px wobble is enough to arm it) nor opens the modal.
 */

import { gitWeb, type GitWebContext } from '~/utils/gitWeb';
import { NavLink } from 'react-router';
import {
  IconClipboardList,
  IconExternalLink,
  IconFileText,
  IconPresentation,
  IconStarFilled,
} from '@tabler/icons-react';
import type {
  CalendarEventWithLinks,
  CalendarFeaturedResource,
  CalendarLinkedAssignment,
} from './types';
import DraftPill from './DraftPill';
import { PageLink, usePagePeek } from '~/components/features/pages';
import { withNavFrom } from '~/utils/navFrom';
import { NEEDS_GIT_ACCOUNT_MESSAGE } from '~/utils/repoAccess';

export type ResourceKind = CalendarFeaturedResource['kind'];

/** One linked resource, flattened out of an event's three link arrays. */
export interface CalendarResource {
  kind: ResourceKind;
  id: string;
  title: string;
  /**
   * Not published, and therefore staff-only. On an assignment it covers the
   * pair the link list has always marked together: an unpublished assignment,
   * or one in an unpublished repository.
   */
  is_draft: boolean;
  /** Assignments only: the anchor the repositories page scrolls to. */
  repoSlug?: string | null;
  /** Assignments only: REPO, QUIZ or FORM, which can change where it goes. */
  assignmentType?: CalendarLinkedAssignment['assignment']['type'];
  /** Assignments only: it needs a Github or Gitlab account the viewer does not have. */
  needsGitAccount?: boolean;
  /** The one the instructor starred, i.e. the one month view shows. */
  featured?: boolean;
}

/**
 * What a viewer's own repository assignment has to say for an assignment link
 * to become a GitHub issue link.
 *
 * `git_repo.name` is the GitHub repository — the name in the issue's URL. The
 * modal used to read `repository.name` here, which `gitRepoAssignment.findForUser`
 * does not return (a GitRepoAssignment has a `git_repo`, and the `repository`
 * relation hangs off THAT), so the check was never true and every student was
 * quietly sent to the repositories page instead. Every other GitHub issue URL
 * in the app is built from `git_repo.name`.
 */
export interface RepositoryAssignmentLinkInfo {
  provider_issue_number?: number | null;
  git_repo?: { name?: string | null } | null;
}

/**
 * Everything a link needs that is about the VIEWER rather than the resource.
 * Threaded from the route, because no grid knows which classroom or which role
 * is looking at it.
 *
 * The last two are the student's own repository assignments. Staff loaders do
 * not send them and should not: staff have no personal repo in the class, so
 * the repositories page IS the right destination for them.
 */
export interface ResourceLinkContext {
  classSlug?: string;
  rolePrefix?: string;
  pagesUrl?: string;
  slidesUrl?: string;
  gitOrgLogin?: string | null;
  /** The classroom's git context (Github org or GitLab class subgroup). */
  git?: GitWebContext;
  repoAssignmentsByAssignmentId?: Record<string, RepositoryAssignmentLinkInfo | undefined>;
}

/** What the loaders fall back to when `PAGES_URL` is unset in development. */
export const PAGES_URL_FALLBACK = 'http://localhost:7100';

/** Where one resource goes, and in what kind of element. */
export type ResourceDestination =
  /** A classroom page: the peek drawer where it is mounted, a new tab where it is not. */
  | { kind: 'page'; pageId: string; href: string }
  /** Off-site or another app: a new tab. */
  | { kind: 'external'; href: string }
  /** Inside this app: a client-side navigation. */
  | { kind: 'internal'; to: string }
  /** Nowhere this viewer can open: drawn as a label, not a link. */
  | { kind: 'none' };

export const resourceDestination = (
  resource: CalendarResource,
  context: ResourceLinkContext = {},
  options: { pageTarget?: 'peek' | 'window' } = {}
): ResourceDestination => {
  const classSlug = context.classSlug ?? '';
  const rolePrefix = context.rolePrefix ?? 'student';

  if (resource.kind === 'page') {
    // 'window': the same in-app page-in-window route the Pages list itself
    // opens a page in (`<rolePrefix>.$class.pages_.$pageId`, every role has
    // one), navigated to like the assignment destination below rather than
    // peeked or opened in a new tab — for a surface (the daybook) that wants
    // its content links to behave like its assignment links, not like a
    // quick reference from the calendar grid.
    if (options.pageTarget === 'window') {
      return {
        kind: 'internal',
        to: withNavFrom(`/${rolePrefix}/${classSlug}/pages/${resource.id}`, 'dashboard'),
      };
    }
    return {
      kind: 'page',
      pageId: resource.id,
      href: `${context.pagesUrl ?? PAGES_URL_FALLBACK}/${classSlug}/${resource.id}`,
    };
  }

  if (resource.kind === 'slide') {
    return { kind: 'external', href: `${context.slidesUrl ?? ''}/${resource.id}` };
  }

  // Repository work the viewer has no git account for: its title, and why.
  if (resource.needsGitAccount) return { kind: 'none' };

  // A student with a repository of their own goes straight to it: the issue
  // for this assignment in ISSUE mode, the repo itself in REPO mode (a push
  // is the submission, there is no issue). Staff go to the assignment page,
  // where the roster and grading live; a student without a repo yet goes to
  // their Assignments page. There is no student repositories page any more.
  const repoAssignment = context.repoAssignmentsByAssignmentId?.[resource.id];
  const repoName = repoAssignment?.git_repo?.name;
  if (context.gitOrgLogin && repoName) {
    const web = gitWeb(context.git ?? { provider: 'GITHUB', login: context.gitOrgLogin });
    return {
      kind: 'external',
      href: repoAssignment?.provider_issue_number
        ? web.issue(repoName, repoAssignment.provider_issue_number)
        : web.repo(repoName),
    };
  }

  // Forms are managed under /admin and /teacher only. /assistant has no forms
  // screen, and the assignment page answers a form assignment there with a
  // 404, so an assistant gets the title without a link.
  if (rolePrefix === 'assistant' && resource.assignmentType === 'FORM') {
    return { kind: 'none' };
  }
  return {
    kind: 'internal',
    to:
      rolePrefix === 'student'
        ? `/student/${classSlug}/assignments`
        : withNavFrom(`/${rolePrefix}/${classSlug}/assignments/${resource.id}`, 'calendar'),
  };
};

/**
 * Everything an event links to, for the viewer whose payload this is, starred
 * one first.
 *
 * The service has already filtered these for the viewer: a student's payload
 * carries no draft page, no draft deck and no link to an unpublished
 * assignment, so "show all" here means all of what they were sent.
 *
 * The sort is stable, so within each group the service's order survives — and
 * putting the starred one first is what makes the week view agree with the
 * month view about which resource matters most.
 *
 * Deduped by kind and id, because the same resource can arrive twice: a link
 * written against a non-recurring event's NULL-date bucket and a link written
 * against one of its dates both surface for the same occurrence. Left alone
 * that is a duplicated React key, a chip drawn twice, and a `+N` counting
 * something the reader can already see.
 */
export const resourcesForEvent = (event: CalendarEventWithLinks): CalendarResource[] => {
  const featured = event.featured_resource ?? null;
  const isFeatured = (kind: ResourceKind, id: string) =>
    featured !== null && featured.kind === kind && featured.id === id;

  const resources: CalendarResource[] = [
    ...(event.pages ?? []).map(({ page }) => ({
      kind: 'page' as const,
      id: page.id,
      title: page.title,
      is_draft: page.is_draft,
      featured: isFeatured('page', page.id),
    })),
    ...(event.slides ?? []).map(({ slide }) => ({
      kind: 'slide' as const,
      id: slide.id,
      title: slide.title,
      is_draft: slide.is_draft,
      featured: isFeatured('slide', slide.id),
    })),
    ...(event.assignments ?? []).map(({ assignment, repository }) => ({
      kind: 'assignment' as const,
      id: assignment.id,
      title: assignment.title,
      is_draft: assignment.is_published === false || repository?.is_published === false,
      repoSlug: repository?.slug ?? null,
      assignmentType: assignment.type,
      ...(assignment.needs_git_account ? { needsGitAccount: true } : {}),
      featured: isFeatured('assignment', assignment.id),
    })),
  ];

  const seen = new Set<string>();
  const unique = resources.filter(resource => {
    const key = resourceKey(resource);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return unique.sort((a, b) => Number(b.featured) - Number(a.featured));
};

/** The one identity a resource has, for React keys and for deduping. */
export const resourceKey = (resource: Pick<CalendarResource, 'kind' | 'id'>): string =>
  `${resource.kind}-${resource.id}`;

/**
 * The starred resource as a `CalendarResource`. It carries no repository slug
 * or assignment type of its own — both live on the event's assignment list,
 * which the starred assignment is always in.
 */
export const featuredResource = (
  featured: CalendarFeaturedResource,
  event: CalendarEventWithLinks
): CalendarResource => {
  const linked =
    featured.kind === 'assignment'
      ? (event.assignments ?? []).find(a => a.assignment.id === featured.id)
      : undefined;
  return {
    ...featured,
    featured: true,
    repoSlug: linked?.repository?.slug ?? null,
    assignmentType: linked?.assignment.type,
    ...(linked?.assignment.needs_git_account ? { needsGitAccount: true } : {}),
  };
};

/**
 * One icon per kind. Exported because a block too short for chips shows the
 * same icons as a cluster, and two icon sets for one kind would be two
 * different answers to "what is this?".
 */
export const RESOURCE_ICONS = {
  page: IconFileText,
  slide: IconPresentation,
  assignment: IconClipboardList,
} as const;

const ICONS = RESOURCE_ICONS;

/** What the accessible name calls each kind, so three links are tellable apart. */
export const KIND_NOUN = {
  page: 'page',
  slide: 'slide deck',
  assignment: 'assignment',
} as const;

/**
 * Where this link is being drawn.
 *
 * - `list` — the detail modal, which has room for a full row per link.
 * - `row`  — the starred line under a month chip: one muted line, truncated.
 * - `chip` — a week block, in a column about 107px wide.
 */
export type ResourceLinkVariant = 'list' | 'row' | 'chip';

/**
 * ── WHY SOME COLOURS CARRY `!` ──────────────────────────────────────────────
 * antd's `genLinkStyle` injects a bare `a { color: colorLink; text-decoration:
 * … }` into the document, and `colorLink` is this app's accent green. It is
 * UNLAYERED, while Tailwind v4 puts its utilities in `@layer utilities` — and
 * unlayered CSS beats layered CSS whatever the specificity, so a plain
 * `text-ink-2` on an `<a>` loses to a bare type selector. The `!` modifier is
 * what climbs back out of the layer.
 *
 * Only the anchor branches are under that rule, but the marker stays on the
 * shared class: branches that have to look identical should not be styled two
 * different ways, and nothing competes for these properties on a `<button>`.
 *
 * The modal's list needs it as much as the other two: a page link is a
 * `<button>` there (the peek drawer) while a deck and an assignment are
 * anchors, so the three rows of one list read as two different colours.
 */
export const LIST_LINK_CLASS = 'flex items-center gap-2 text-sm text-ink-1! hover:text-ink-0!';

/**
 * Each variant's own resting size — split out from VARIANT_CLASS/LABEL_CLASS
 * so one caller (the daybook's linked-content list, which has more room than
 * a month chip's starred line) can size its `row` up without a second variant
 * that duplicates every other `row` class.
 */
const TEXT_CLASS: Record<ResourceLinkVariant, string> = {
  list: 'text-sm',
  row: 'text-xs',
  chip: 'text-[0.6875rem]',
};

const VARIANT_CLASS: Record<ResourceLinkVariant, string> = {
  list: LIST_LINK_CLASS,
  row:
    'flex items-center gap-1 pl-2 pr-1 w-full min-w-0 text-ink-2! no-underline! rounded ' +
    'hover:text-ink-0! hover:underline! transition-colors ' +
    'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent',
  // `pointer-events-auto` is load-bearing: a week block hands its whole area
  // to the event's button and makes the column over it transparent to the
  // pointer, so a chip is only pressable because it asks to be.
  chip:
    'pointer-events-auto inline-flex items-center gap-1 min-w-0 max-w-full rounded px-1 py-px ' +
    'leading-none text-ink-2! no-underline! bg-white/70 dark:bg-black/40 ' +
    'hover:text-ink-0! hover:bg-white dark:hover:bg-black/80 transition-colors ' +
    'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent',
};

/**
 * The same boxes for a resource this viewer has nowhere to open: the layout
 * of each variant without its link colour, underline or hover. The chip stays
 * pointer-active so its truncated title still shows as a tooltip.
 */
const LABEL_CLASS: Record<ResourceLinkVariant, string> = {
  list: 'flex items-center gap-2 text-ink-2',
  row: 'flex items-center gap-1 pl-2 pr-1 w-full min-w-0 text-ink-2',
  chip:
    'pointer-events-auto inline-flex items-center gap-1 min-w-0 max-w-full rounded px-1 py-px ' +
    'leading-none text-ink-2 bg-white/70 dark:bg-black/40',
};

const ICON_SIZE: Record<ResourceLinkVariant, number> = { list: 18, row: 12, chip: 12 };

/**
 * `PageLink` takes no event handlers of its own — it decides between a button
 * and an anchor — so a page link stops propagation from a wrapper instead.
 * The wrapper has to lay out like whatever it holds, or a chip stops sizing
 * itself to its column.
 */
const WRAPPER_CLASS: Record<ResourceLinkVariant, string> = {
  list: 'block min-w-0',
  row: 'block min-w-0',
  // Pointer-active for the same reason the chip itself is: the wrapper is what
  // carries the stop-propagation handlers, so it has to be hit first.
  chip: 'pointer-events-auto inline-flex min-w-0 max-w-full',
};

export interface ResourceLinkProps {
  resource: CalendarResource;
  context?: ResourceLinkContext;
  variant: ResourceLinkVariant;
  /**
   * Mark the starred one with a filled star, so a week block says the same
   * thing about it that the month cell does. Off in the modal, where the star
   * is an editable control rather than a label.
   */
  showStar?: boolean;
  /** Override the variant's own resting text size, everything else unchanged. */
  textClassName?: string;
  /**
   * 'peek' (default): a page opens the peek drawer where mounted, else a new
   * tab — the calendar grid's own quick-reference behavior. 'window': a page
   * navigates in-app to the same page-in-window route the Pages list opens
   * it in, same as this link's own assignment destination — for a surface
   * (the daybook) whose content links should behave like its assignment
   * links, not like the calendar's.
   */
  pageTarget?: 'peek' | 'window';
}

const ResourceLink = ({
  resource,
  context = {},
  variant,
  showStar = false,
  textClassName,
  pageTarget = 'peek',
}: ResourceLinkProps) => {
  const Icon = ICONS[resource.kind];
  // Null wherever the peek drawer is not mounted (the /admin shell) — which is
  // also where a page opens in a new tab, so the ↗ follows the BEHAVIOUR
  // rather than the kind.
  const peek = usePagePeek();
  const destination = resourceDestination(resource, context, { pageTarget });

  /**
   * "Open page Logistics": a truncated title beside an icon names nothing.
   * A draft says so in the name as well as in its pill — only staff are ever
   * handed one, and "your class cannot see this yet" is the whole point of it.
   */
  const label = `Open ${KIND_NOUN[resource.kind]} ${resource.title}${
    resource.is_draft ? ' (draft)' : ''
  }`;
  const textClass = textClassName ?? TEXT_CLASS[variant];
  const className = `${VARIANT_CLASS[variant]} ${textClass}`;
  const size = ICON_SIZE[variant];

  const body = (newTab: boolean, linked = true) => (
    <>
      <Icon size={size} className={variant === 'list' ? 'text-ink-3' : 'shrink-0'} />
      {showStar && resource.featured && (
        <IconStarFilled
          size={variant === 'list' ? 12 : 9}
          aria-hidden
          className="shrink-0 text-amber-500/90"
        />
      )}
      <span className={variant !== 'list' ? 'truncate' : linked ? 'underline' : undefined}>
        {resource.title}
      </span>
      {resource.is_draft && <DraftPill />}
      {newTab && (
        <IconExternalLink size={variant === 'list' ? 14 : 11} className="shrink-0 text-ink-3" />
      )}
    </>
  );

  // React's synthetic handlers are what dnd-kit's listeners are too, so
  // stopping propagation here is enough to keep a press off the drag layer.
  // `mousedown` as well as `pointerdown`: the grid's own drag-to-select
  // listens for the mouse event, and a chip is drawn over a droppable cell.
  const stop = {
    onPointerDown: (e: React.PointerEvent) => e.stopPropagation(),
    onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
    onClick: (e: React.MouseEvent) => e.stopPropagation(),
  };

  // No destination: the title, not a control, so no "Open …" name. It still
  // stops the press, so a click on a week chip does not arm the drag layer.
  if (destination.kind === 'none') {
    const needsGitAccount = resource.needsGitAccount === true;
    // The reason has a line of its own where there is room (the event details,
    // the daybook); a grid's chip or starred line has it as the tooltip.
    const showsReason = needsGitAccount && (variant === 'list' || pageTarget === 'window');
    const titleLine = (
      <span
        {...stop}
        title={
          needsGitAccount && !showsReason
            ? `${resource.title}: ${NEEDS_GIT_ACCOUNT_MESSAGE}`
            : resource.title
        }
        className={`${LABEL_CLASS[variant]} ${textClass}`}
      >
        {body(false, false)}
      </span>
    );
    if (!showsReason) return titleLine;
    return (
      <span className="block min-w-0">
        {titleLine}
        <span
          className="mt-0.5 block text-xs text-ink-3"
          style={{ paddingLeft: size + (variant === 'list' ? 8 : 12) }}
          data-testid="assignment-needs-git-account"
        >
          {NEEDS_GIT_ACCOUNT_MESSAGE}
        </span>
      </span>
    );
  }

  if (destination.kind === 'page') {
    return (
      <span {...stop} className={WRAPPER_CLASS[variant]}>
        <PageLink
          pageId={destination.pageId}
          title={resource.title}
          href={destination.href}
          className={className}
          ariaLabel={label}
          from="calendar"
        >
          {body(!peek)}
        </PageLink>
      </span>
    );
  }

  if (destination.kind === 'external') {
    return (
      <a
        {...stop}
        href={destination.href}
        target="_blank"
        rel="noopener noreferrer"
        title={resource.title}
        aria-label={label}
        className={className}
      >
        {body(true)}
      </a>
    );
  }

  return (
    <NavLink
      {...stop}
      to={destination.to}
      title={resource.title}
      aria-label={label}
      className={className}
    >
      {body(false)}
    </NavLink>
  );
};

export default ResourceLink;

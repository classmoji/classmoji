import getPrisma, { GIT_IDENTITY } from '@classmoji/database';
import {
  assignmentNeedsGitAccount,
  displayUsername,
  isReleased,
  openToStudents,
} from '@classmoji/utils';
import type { Prisma, Role } from '@classmoji/database/client';
import * as entitlementService from './entitlement.service.ts';
import { isLaunchOnlyUser } from './launchOnly.ts';

/**
 * Resource View Service
 * Manages page view tracking for presence indicators (Notion-style "who's viewing")
 */

const HISTORY_WINDOW_DAYS = 7;

/** The settings columns {@link resourceViewFlags} reads. */
export interface ResourceViewSettings {
  recent_viewers_enabled?: boolean | null;
  recently_viewed_enabled?: boolean | null;
}

/**
 * Two independent gates over the same `resource_views` table: `recentViewers`
 * for the "who else is viewing this page" presence read, `recentlyViewed` for
 * the dashboard's own "what did I open recently" read. The single place every
 * caller reads both from, so the `?? true` default can't drift between call
 * sites.
 */
export const resourceViewFlags = (settings: ResourceViewSettings | null | undefined) => ({
  recentViewers: settings?.recent_viewers_enabled ?? true,
  recentlyViewed: settings?.recently_viewed_enabled ?? true,
});

/**
 * Normalize a URL pathname by stripping the role prefix and classroom slug.
 * Examples:
 *   /admin/cs101/pages/abc -> pages/abc
 *   /student/cs101/dashboard -> dashboard
 *   /assistant/cs101/modules/intro -> modules/intro
 *
 * @param {string} pathname - The full URL pathname
 * @returns {string} - Normalized path without role prefix and classroom slug
 */
export function normalizePath(pathname: string): string {
  // Remove leading slash, split by /
  const segments = pathname.replace(/^\//, '').split('/');

  // Role prefixes that should be stripped. Every prefix the app serves must be
  // listed: an unlisted one falls through to the non-role branch below, which
  // strips only ONE segment, so the same page recorded under two prefixes
  // produces two different resource_paths and the viewers never merge.
  const rolePatterns = ['admin', 'teacher', 'student', 'assistant'];

  if (rolePatterns.includes(segments[0])) {
    // Skip role (segments[0]) and classroom slug (segments[1])
    // Return everything after, or 'dashboard' if nothing left
    return segments.slice(2).join('/') || 'dashboard';
  }

  // For non-role paths (public routes like /$class/pages/$pageId)
  // Skip just the classroom slug (segments[0])
  return segments.slice(1).join('/') || 'dashboard';
}

/**
 * Record a page view (upsert pattern).
 * Creates a new record or updates last_viewed_at if exists.
 * Designed to be called fire-and-forget to avoid blocking page loads.
 *
 * @param {Object} params
 * @param {string} params.resourcePath - Normalized resource path
 * @param {string} params.userId - User ID
 * @param {string} params.classroomId - Classroom ID
 * @param {string} [params.viewedAsRole] - The role/view used (OWNER, STUDENT, etc.)
 * @returns {Promise<Object|null>} - The created/updated record or null on error
 */
export async function recordView({
  resourcePath,
  userId,
  classroomId,
  viewedAsRole,
}: {
  resourcePath: string;
  userId: string;
  classroomId: string;
  viewedAsRole?: Role | null;
}): Promise<Prisma.ResourceViewGetPayload<Record<string, never>> | null> {
  if (!resourcePath || !userId || !classroomId) {
    console.warn('[ResourceView] Missing required fields', {
      resourcePath,
      userId,
      classroomId,
    });
    return null;
  }

  try {
    return await getPrisma().resourceView.upsert({
      where: {
        resource_path_user_id_classroom_id: {
          resource_path: resourcePath,
          user_id: userId,
          classroom_id: classroomId,
        },
      },
      create: {
        resource_path: resourcePath,
        user_id: userId,
        classroom_id: classroomId,
        viewed_as_role: viewedAsRole || null,
      },
      update: {
        last_viewed_at: new Date(),
        viewed_as_role: viewedAsRole || undefined, // Only update if provided
      },
    });
  } catch (error: unknown) {
    // Log but don't throw - this is fire-and-forget
    console.error(
      '[ResourceView] Failed to record view:',
      error instanceof Error ? error.message : String(error)
    );
    return null;
  }
}

/**
 * Get recent viewers for a specific resource path in a classroom.
 * Returns viewers from the last N days, optionally excluding the current user.
 *
 * @param {Object} params
 * @param {string} params.resourcePath - Normalized resource path
 * @param {string} params.classroomId - Classroom ID
 * @param {string} [params.excludeUserId] - User ID to exclude (typically current user)
 * @param {number} [params.limit=10] - Maximum number of viewers to return
 * @param {boolean} [params.includeRoles=false] - Include classroom membership roles
 * @returns {Promise<Array>} - Array of { user, lastViewedAt, role? } objects
 */
export async function getRecentViewers({
  resourcePath,
  classroomId,
  excludeUserId = null,
  limit = 10,
  includeRoles = false,
}: {
  resourcePath: string;
  classroomId: string;
  excludeUserId?: string | null;
  limit?: number;
  includeRoles?: boolean;
}): Promise<Array<ReturnType<typeof buildViewerObject>>> {
  try {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - HISTORY_WINDOW_DAYS);

    const whereClause: Prisma.ResourceViewWhereInput = {
      resource_path: resourcePath,
      classroom_id: classroomId,
      last_viewed_at: {
        gte: cutoffDate,
      },
    };

    // Exclude current user from results if specified
    if (excludeUserId) {
      whereClause.user_id = { not: excludeUserId };
    }

    const views = await getPrisma().resourceView.findMany({
      where: whereClause,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            image: true,
            ...GIT_IDENTITY,
          },
        },
      },
      orderBy: {
        last_viewed_at: 'desc',
      },
      take: limit,
    });

    // Fetch roles from membership as fallback for records without viewed_as_role
    const userRoles = await fetchUserRoles(views, classroomId, includeRoles);

    return views.map(view => buildViewerObject(view, userRoles, includeRoles));
  } catch (error: unknown) {
    // Log but return empty array to prevent page crashes
    console.error(
      '[ResourceView] Failed to fetch recent viewers:',
      error instanceof Error ? error.message : String(error)
    );
    return [];
  }
}

/**
 * Shared helper: fetch user roles from classroom memberships
 */
type ResourceViewWithUser = Prisma.ResourceViewGetPayload<{
  include: {
    user: {
      select: {
        id: true;
        name: true;
        image: true;
        accounts: (typeof GIT_IDENTITY)['accounts'];
      };
    };
  };
}>;

async function fetchUserRoles(
  views: ResourceViewWithUser[],
  classroomId: string,
  includeRoles: boolean
): Promise<Record<string, string>> {
  if (!includeRoles || views.length === 0) return {};

  const userIds = [...new Set(views.map(v => v.user.id))];
  const memberships = await getPrisma().classroomMembership.findMany({
    where: {
      classroom_id: classroomId,
      user_id: { in: userIds },
    },
    select: {
      user_id: true,
      role: true,
    },
  });
  return Object.fromEntries(memberships.map(m => [m.user_id, m.role]));
}

/**
 * Shared helper: build viewer object with avatar URL and optional role
 * Prioritizes stored viewed_as_role, falls back to membership lookup
 */
function buildViewerObject(
  view: ResourceViewWithUser,
  userRoles: Record<string, string>,
  includeRoles: boolean
) {
  const avatar_url = view.user.image || null;

  const viewerData: {
    user: { id: string; name: string | null; login: string | null; avatar_url: string | null };
    lastViewedAt: Date;
    role?: string | null;
  } = {
    user: {
      id: view.user.id,
      name: view.user.name,
      login: displayUsername(view.user),
      avatar_url,
    },
    lastViewedAt: view.last_viewed_at,
  };

  if (includeRoles) {
    // Use stored role from view record, fall back to membership for older records
    viewerData.role = view.viewed_as_role || userRoles[view.user.id] || null;
  }

  return viewerData;
}

/**
 * Get recent viewers for multiple resource paths in a single query.
 * Returns a map of resourcePath -> { viewers, totalCount }.
 * Useful for pages lists where we need viewers for many resources at once.
 *
 * @param {Object} params
 * @param {string[]} params.resourcePaths - Array of normalized resource paths
 * @param {string} params.classroomId - Classroom ID
 * @param {number} [params.limitPerPath=5] - Maximum viewers per resource
 * @param {boolean} [params.includeTotalCount=false] - Include total count per path
 * @param {boolean} [params.includeRoles=false] - Include classroom membership roles
 * @returns {Promise<Map<string, { viewers: Array, totalCount?: number }>>}
 */
export async function getRecentViewersForPaths({
  resourcePaths,
  classroomId,
  limitPerPath = 5,
  includeTotalCount = false,
  includeRoles = false,
}: {
  resourcePaths: string[];
  classroomId: string;
  limitPerPath?: number;
  includeTotalCount?: boolean;
  includeRoles?: boolean;
}): Promise<
  Map<
    string,
    | ReturnType<typeof buildViewerObject>[]
    | { viewers: ReturnType<typeof buildViewerObject>[]; totalCount: number }
  >
> {
  const result = new Map();

  if (!resourcePaths?.length || !classroomId) {
    return result;
  }

  try {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - HISTORY_WINDOW_DAYS);

    // Fetch all views for the given paths in one query
    const views = await getPrisma().resourceView.findMany({
      where: {
        resource_path: { in: resourcePaths },
        classroom_id: classroomId,
        last_viewed_at: { gte: cutoffDate },
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            image: true,
            ...GIT_IDENTITY,
          },
        },
      },
      orderBy: { last_viewed_at: 'desc' },
    });

    // Fetch roles using shared helper
    const userRoles = await fetchUserRoles(views, classroomId, includeRoles);

    // Group views by resource_path, track total counts
    const groupedViews: Record<string, ReturnType<typeof buildViewerObject>[]> = {};
    const totalCounts: Record<string, number> = {};

    for (const view of views) {
      if (!groupedViews[view.resource_path]) {
        groupedViews[view.resource_path] = [];
        totalCounts[view.resource_path] = 0;
      }

      // Always count for total
      totalCounts[view.resource_path]++;

      // Only add to viewers array if under the limit
      if (groupedViews[view.resource_path].length < limitPerPath) {
        groupedViews[view.resource_path].push(buildViewerObject(view, userRoles, includeRoles));
      }
    }

    // Convert to Map with optional totalCount
    for (const [path, viewers] of Object.entries(groupedViews)) {
      if (includeTotalCount) {
        result.set(path, { viewers, totalCount: totalCounts[path] });
      } else {
        result.set(path, viewers);
      }
    }

    return result;
  } catch (error: unknown) {
    console.error(
      '[ResourceView] Failed to fetch viewers for paths:',
      error instanceof Error ? error.message : String(error)
    );
    return result;
  }
}

export type RecentlyViewedKind = 'page' | 'slide' | 'assignment' | 'quiz' | 'form';

export interface RecentlyViewedItem {
  kind: RecentlyViewedKind;
  id: string;
  title: string;
  /** Null for work the viewer cannot open yet (`needsGitAccount`). */
  href: string | null;
  /** Another app's own origin (slides, the pages app's form fill page) — open in a new tab. */
  external: boolean;
  viewedAt: Date;
  /** `kind: 'assignment'` only — REPO/QUIZ/FORM, so the card can draw the same per-type icon `ASSIGNMENT_TYPE_META` does elsewhere. */
  assignmentType?: string;
  /** A repository assignment, for a learner with no Github or Gitlab account: no link. */
  needsGitAccount?: boolean;
}

/** `resource_path`'s own first segment (see `normalizePath`) for each kind this card shows. */
const PATH_PREFIX_TO_KIND: Record<string, RecentlyViewedKind> = {
  pages: 'page',
  slides: 'slide',
  assignments: 'assignment',
  quizzes: 'quiz',
  forms: 'form',
};

const hrefFor = (
  kind: RecentlyViewedKind,
  id: string,
  ctx: { rolePrefix: string; classSlug: string; pagesUrl: string; slidesUrl: string }
): { href: string; external: boolean } => {
  switch (kind) {
    case 'page':
      // `?from=dashboard`: the page/assignment/quiz detail screens each read
      // this (`~/utils/navFrom.ts`, a webapp-local convention this shared
      // package can't import) to breadcrumb back to the dashboard instead of
      // their own default (the Pages/Assignments/Quizzes list).
      return {
        href: `/${ctx.rolePrefix}/${ctx.classSlug}/pages/${id}?from=dashboard`,
        external: false,
      };
    case 'slide':
      // Slides is a separate app/origin; it records its own views directly
      // as `slides/<id>` (see apps/slides/app/routes/$slideId/route.tsx).
      return { href: `${ctx.slidesUrl}/${id}`, external: true };
    case 'assignment':
      return {
        href: `/${ctx.rolePrefix}/${ctx.classSlug}/assignments/${id}?from=dashboard`,
        external: false,
      };
    case 'quiz':
      return {
        href: `/${ctx.rolePrefix}/${ctx.classSlug}/quizzes/${id}?from=dashboard`,
        external: false,
      };
    case 'form':
      // Forms live entirely on the pages app's own origin, keyed by slug, not
      // id (see apps/pages/app/forms/fill/fill.tsx's own recordView call).
      return { href: `${ctx.pagesUrl}/${ctx.classSlug}/forms/${id}`, external: true };
  }
};

/**
 * This user's own recently-viewed content in this classroom — individual
 * pages, slide decks, assignment pages, quizzes and forms, newest first.
 * Never a "high-level" list/tab page (the bare Pages/Modules/Assignments/
 * Quizzes/Slides lists, Grading, Calendar, the dashboard itself, …): those
 * normalize to a `resource_path` with no second segment (`dashboard`,
 * `pages`, `modules`, …), which the `kind && id` check below excludes.
 *
 * Oversamples the raw rows (there is no row-level way to express "has a
 * second path segment" in a `where`) and stops once `limit` distinct
 * (kind, id) pairs are found — rows arrive newest first, so a (kind, id)
 * pair's FIRST row is its most recent view; a duplicate (a quiz's own
 * `quizzes/<id>/attempt/<attemptId>` sub-path, visited after the quiz's own
 * page) is simply skipped, not counted again.
 *
 * A row whose content no longer resolves (deleted since the view) is
 * dropped rather than shown with no title.
 */
interface RecentContentRow {
  kind: RecentlyViewedKind;
  id: string;
  title: string;
  href: string | null;
  external: boolean;
  at: Date;
  assignmentType?: string;
  needsGitAccount?: boolean;
}

/**
 * Resolves a `(kind, id) -> at` map (the caller's own recency source, be it
 * `resource_views` or the audit log) into titled, linkable rows: the shared
 * part of `getRecentlyViewedByUser` and `getRecentlyEditedByUser`, which
 * differ only in where `seen` comes from. `includeDrafts` false also hides a
 * SCHEDULED assignment/quiz, same as `openToStudents` everywhere else.
 */
async function resolveRecentContentRows(
  seen: Map<string, { kind: RecentlyViewedKind; id: string; at: Date }>,
  {
    classroomId,
    includeDrafts,
    rolePrefix,
    classSlug,
    pagesUrl,
    slidesUrl,
    learnerId = null,
  }: {
    classroomId: string;
    /** The student whose list this is; null for staff, who always have the links. */
    learnerId?: string | null;
    includeDrafts: boolean;
    rolePrefix: string;
    classSlug: string;
    pagesUrl: string;
    slidesUrl: string;
  }
): Promise<RecentContentRow[]> {
  if (seen.size === 0) return [];

  const idsByKind: Record<RecentlyViewedKind, string[]> = {
    page: [],
    slide: [],
    assignment: [],
    quiz: [],
    form: [],
  };
  for (const { kind, id } of seen.values()) idsByKind[kind].push(id);

  const [pages, slides, assignments, quizzes, forms] = await Promise.all([
    idsByKind.page.length
      ? getPrisma().page.findMany({
          where: {
            id: { in: idsByKind.page },
            classroom_id: classroomId,
            is_draft: includeDrafts ? undefined : false,
          },
          select: { id: true, title: true },
        })
      : [],
    idsByKind.slide.length
      ? getPrisma().slide.findMany({
          where: {
            id: { in: idsByKind.slide },
            classroom_id: classroomId,
            is_draft: includeDrafts ? undefined : false,
          },
          select: { id: true, title: true },
        })
      : [],
    idsByKind.assignment.length
      ? getPrisma().assignment.findMany({
          where: {
            id: { in: idsByKind.assignment },
            module: { classroom_id: classroomId },
            is_published: includeDrafts ? undefined : true,
          },
          select: {
            id: true,
            title: true,
            type: true,
            is_published: true,
            release_at: true,
            repository: { select: { is_published: true } },
            form: { select: { status: true } },
          },
        })
      : [],
    idsByKind.quiz.length
      ? getPrisma().quiz.findMany({
          where: {
            id: { in: idsByKind.quiz },
            classroom_id: classroomId,
            status: includeDrafts ? undefined : { not: 'DRAFT' },
          },
          select: {
            id: true,
            name: true,
            assignment: { select: { is_published: true, release_at: true } },
          },
        })
      : [],
    idsByKind.form.length
      ? getPrisma().form.findMany({
          where: {
            // A view row names a form by its slug (the fill page's path), an
            // audit row by its id: either finds it.
            OR: [{ slug: { in: idsByKind.form } }, { id: { in: idsByKind.form } }],
            classroom_id: classroomId,
            status: includeDrafts ? undefined : { not: 'DRAFT' },
          },
          select: { id: true, slug: true, title: true },
        })
      : [],
  ]);

  // A student never sees a SCHEDULED assignment or quiz as a live, clickable
  // card — the draft check above (is_published) is not the whole rule: an
  // assignment released later than now, or a quiz whose owning assignment
  // is, stays hidden here the same way openToStudents hides it everywhere
  // else (Assignments page, Modules page, calendar).
  const quizzesVisibleAnswer =
    !includeDrafts && (assignments.length > 0 || quizzes.length > 0)
      ? await entitlementService.quizzesVisible(classroomId)
      : true;
  const now = new Date();
  const visibleAssignments = includeDrafts
    ? assignments
    : assignments.filter(a => openToStudents(a, now, { quizzesVisible: quizzesVisibleAnswer }));
  const visibleQuizzes = includeDrafts
    ? quizzes
    : quizzes.filter(
        q =>
          quizzesVisibleAnswer &&
          !!q.assignment?.is_published &&
          isReleased(q.assignment.release_at, now)
      );

  const titleByKey = new Map<string, string>();
  const assignmentTypeById = new Map<string, string>();
  for (const p of pages) titleByKey.set(`page:${p.id}`, p.title);
  for (const s of slides) titleByKey.set(`slide:${s.id}`, s.title);
  for (const a of visibleAssignments) {
    titleByKey.set(`assignment:${a.id}`, a.title);
    assignmentTypeById.set(a.id, a.type);
  }
  for (const q of visibleQuizzes) titleByKey.set(`quiz:${q.id}`, q.name);
  // The form's address is its slug, whichever of the two named it.
  const formSlugByRef = new Map<string, string>();
  for (const f of forms) {
    for (const ref of [f.slug, f.id]) {
      titleByKey.set(`form:${ref}`, f.title);
      formSlugByRef.set(ref, f.slug);
    }
  }

  // Asked only when it can matter. A failed lookup keeps the links, as on the
  // student screens.
  const launchOnly =
    learnerId !== null && visibleAssignments.some(a => assignmentNeedsGitAccount(a.type, true))
      ? await isLaunchOnlyUser(learnerId).catch(() => false)
      : false;

  const ctx = { rolePrefix, classSlug, pagesUrl, slidesUrl };
  const rows: RecentContentRow[] = [];
  for (const { kind, id, at } of seen.values()) {
    const title = titleByKey.get(`${kind}:${id}`);
    if (!title) continue;
    const { href, external } = hrefFor(
      kind,
      kind === 'form' ? (formSlugByRef.get(id) ?? id) : id,
      ctx
    );
    const assignmentType = kind === 'assignment' ? assignmentTypeById.get(id) : undefined;
    const needsGitAccount = assignmentNeedsGitAccount(assignmentType, launchOnly);
    rows.push({
      kind,
      id,
      title,
      href: needsGitAccount ? null : href,
      external,
      at,
      assignmentType,
      ...(needsGitAccount ? { needsGitAccount: true } : {}),
    });
  }
  return rows;
}

export async function getRecentlyViewedByUser({
  userId,
  classroomId,
  rolePrefix,
  classSlug,
  pagesUrl,
  slidesUrl,
  includeDrafts,
  limit = 6,
}: {
  userId: string;
  classroomId: string;
  rolePrefix: string;
  classSlug: string;
  pagesUrl: string;
  slidesUrl: string;
  /**
   * Whether this viewer's own role may see draft/unpublished content (the
   * teaching team) — required, no default, so a caller must decide it from
   * its own gate rather than risk a student seeing a title that's since been
   * taken back to draft. A STUDENT never does, even for something they
   * genuinely opened before it was pulled back.
   */
  includeDrafts: boolean;
  limit?: number;
}): Promise<RecentlyViewedItem[]> {
  const rows = await getPrisma().resourceView.findMany({
    where: { user_id: userId, classroom_id: classroomId },
    orderBy: { last_viewed_at: 'desc' },
    select: { resource_path: true, last_viewed_at: true },
    // Oversample: most of a person's page views are the high-level lists
    // this filters out, and a duplicate (kind, id) sub-path costs a row too.
    take: limit * 8,
  });

  const seen = new Map<string, { kind: RecentlyViewedKind; id: string; at: Date }>();
  for (const row of rows) {
    if (seen.size >= limit) break;
    const [prefix, id] = row.resource_path.split('/');
    const kind = PATH_PREFIX_TO_KIND[prefix];
    if (!kind || !id) continue;
    const key = `${kind}:${id}`;
    if (!seen.has(key)) seen.set(key, { kind, id, at: row.last_viewed_at });
  }

  const resolved = await resolveRecentContentRows(seen, {
    classroomId,
    learnerId: includeDrafts ? null : userId,
    includeDrafts,
    rolePrefix,
    classSlug,
    pagesUrl,
    slidesUrl,
  });
  return resolved.map(({ at, ...rest }) => ({ ...rest, viewedAt: at }));
}

export type RecentlyEditedKind = RecentlyViewedKind;

export interface RecentlyEditedItem {
  kind: RecentlyViewedKind;
  id: string;
  title: string;
  href: string | null;
  external: boolean;
  editedAt: Date;
  assignmentType?: string;
}

/** `audit_logs.resource_type` for each kind {@link getRecentlyEditedByUser} shows. */
const AUDIT_RESOURCE_TYPE_TO_KIND: Record<string, RecentlyViewedKind> = {
  PAGES: 'page',
  SLIDES: 'slide',
  ASSIGNMENT: 'assignment',
  QUIZ: 'quiz',
  FORMS: 'form',
};

/**
 * This user's own recent edits to this classroom's content — the same five
 * kinds {@link getRecentlyViewedByUser} shows (pages, slide decks, assignment
 * pages, quizzes and forms), newest first, sourced from the audit log's own
 * CREATE/UPDATE rows for this user instead of `resource_views`.
 *
 * Owner-only today (the dashboard's "Recently Edited" card, beside its
 * existing "Recently Viewed" one): always `includeDrafts`, since an owner
 * sees their own drafts regardless of who last viewed them.
 */
export async function getRecentlyEditedByUser({
  userId,
  classroomId,
  rolePrefix,
  classSlug,
  pagesUrl,
  slidesUrl,
  limit = 6,
}: {
  userId: string;
  classroomId: string;
  rolePrefix: string;
  classSlug: string;
  pagesUrl: string;
  slidesUrl: string;
  limit?: number;
}): Promise<RecentlyEditedItem[]> {
  const rows = await getPrisma().auditLog.findMany({
    where: {
      user_id: userId,
      classroom_id: classroomId,
      resource_type: { in: Object.keys(AUDIT_RESOURCE_TYPE_TO_KIND) },
      action: { in: ['CREATE', 'UPDATE'] },
      resource_id: { not: null },
    },
    // `updated_at` is the LAST occurrence a row stands for (`AuditLog`'s own
    // doc comment: repeat identical actions merge into one row), the real
    // "most recently edited" timestamp — `timestamp` is only the first.
    orderBy: { updated_at: 'desc' },
    select: { resource_type: true, resource_id: true, updated_at: true },
    take: limit * 8,
  });

  const seen = new Map<string, { kind: RecentlyViewedKind; id: string; at: Date }>();
  for (const row of rows) {
    if (seen.size >= limit) break;
    const kind = AUDIT_RESOURCE_TYPE_TO_KIND[row.resource_type];
    const id = row.resource_id;
    if (!kind || !id) continue;
    const key = `${kind}:${id}`;
    if (!seen.has(key)) seen.set(key, { kind, id, at: row.updated_at });
  }

  const resolved = await resolveRecentContentRows(seen, {
    classroomId,
    includeDrafts: true,
    rolePrefix,
    classSlug,
    pagesUrl,
    slidesUrl,
  });
  return resolved.map(({ at, ...rest }) => ({ ...rest, editedAt: at }));
}

/**
 * Clean up old views beyond the history window.
 * Can be run periodically via cron/scheduled task.
 *
 * @param {number} [daysToKeep=HISTORY_WINDOW_DAYS] - Days of history to retain
 * @returns {Promise<number>} - Number of records deleted
 */
export async function cleanupOldViews(daysToKeep: number = HISTORY_WINDOW_DAYS): Promise<number> {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);

  const result = await getPrisma().resourceView.deleteMany({
    where: {
      last_viewed_at: {
        lt: cutoffDate,
      },
    },
  });

  return result.count;
}

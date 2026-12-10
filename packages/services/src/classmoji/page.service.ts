import { reportError } from '@classmoji/utils/error-report';
import getPrisma, { USER_PUBLIC_SELECT } from '@classmoji/database';
import { titleToIdentifier, isUsableSitePageSlug, withLogins } from '@classmoji/utils';
import { uniqueViolationTarget } from './uniqueViolation.ts';
import { LINKED_RESOURCE_ORDER_BY } from './resourceLinkOrder.ts';
import { ContentService } from '../content/ContentService.ts';
import { getGitProvider } from '../git/index.ts';
import type { GitLabProvider } from '../git/GitLabProvider.ts';
import { recordContentAssets, removeContentAssetFolder } from './contentAssets.service.ts';
import {
  canServeSignedContent,
  shouldCreatePrivateContentRepo,
} from './contentDelivery.service.ts';
import { indexOneFile } from './contentIndex.service.ts';
import { recordTermUsesFromContent } from './lexicon.service.ts';
import * as contentManifestService from './contentManifest.service.ts';
import * as notificationService from './notification.service.ts';
import { assertCanCreateContent } from './planLimits.ts';
import {
  blankPageContentJson,
  preparePageContent,
  previewBranchName,
} from './pageContent.service.ts';
import { storeCommittedAssetPaths } from './pageHtmlBlocks.ts';
import type { Prisma } from '@classmoji/database/client';
import * as gitlabInstanceService from './gitlabInstance.service.ts';

interface PageQueryOptions {
  includeClassroom?: boolean;
  includeCreator?: boolean;
  includeLinks?: boolean;
}

/**
 * Page Service
 * Manages page CRUD operations
 */

// ─── Page slug allocation ───────────────────────────────────────────────────
// `slug` is the page's address on the classroom's public course site
// (`{subdomain}.classmoji.io/{slug}`) and is unique per classroom. It is set
// once at create and never updated — renaming a page must not break a URL that
// is already in circulation.

/**
 * Highest numeric fallback: `{base}-2` … `{base}-50`. Mirrored by `max_suffix`
 * in the 20260821003300_page_slug_backfill_and_unique migration so a row
 * renamed there and a page created here are named by the same rule. The
 * migration additionally falls back to an id suffix; this does not, on purpose
 * — a release command must never fail, but a human creating their 50th "Lab 1"
 * is better served by an error than by `lab-1-a3f9c210`.
 */
export const PAGE_SLUG_MAX_SUFFIX = 50;

/** Error `code` set when every slug candidate for a new page is taken. */
export const PAGE_SLUG_UNAVAILABLE = 'PAGE_SLUG_UNAVAILABLE';

/**
 * The unique index a colliding page SLUG violates, and the field set Prisma
 * reports for it.
 *
 * `pages` carries TWO composite uniques — [classroom_id, title] and
 * [classroom_id, slug] — so a bare `code === 'P2002'` test is wrong: it would
 * turn "a page with this title already exists", which the user must see and
 * fix, into a silent walk down slug candidates that all fail on the title and
 * end in a bogus PAGE_SLUG_UNAVAILABLE. Matching is EXACT on the field set.
 *
 * Prisma does not pin the shape of `meta.target`: depending on driver and
 * version it is an array of field names, the raw constraint name, or that name
 * inside a one-element array. All three are handled — the same reasoning, and
 * the same shape, as `isClassroomSlugConflict` in classroomSlug.ts.
 */
const PAGE_SLUG_INDEX_NAME = 'pages_classroom_id_slug_key';
const PAGE_SLUG_FIELD_SET = 'classroom_id,slug';

const targetTokens = (target: unknown): string[] => {
  const raw = Array.isArray(target) ? target : typeof target === 'string' ? target.split(',') : [];
  return raw.map(t => String(t).trim().toLowerCase()).filter(Boolean);
};

/** Is this error a unique violation on the page (classroom_id, slug) index? */
export function isPageSlugConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ((error as { code?: unknown }).code !== 'P2002') return false;

  const tokens = targetTokens(uniqueViolationTarget(error));
  if (tokens.length === 0) return false;
  if (tokens.length === 1 && tokens[0] === PAGE_SLUG_INDEX_NAME) return true;
  return [...tokens].sort().join(',') === PAGE_SLUG_FIELD_SET;
}

/**
 * The slugs to try, in order, for a page with this title: the derived slug,
 * then `{base}-2` … `{base}-N`.
 *
 * Returns `[]` when the title has no slug-usable characters — the page then
 * gets slug NULL, never '' (an empty string is an ordinary value under the
 * unique index and a second one would collide; NULL is exempt). That the old
 * code wrote '' here is exactly what the backfill migration had to clean up.
 *
 * A base that lands on a RESERVED_PAGE_SLUGS entry is skipped rather than
 * offered: `{subdomain}/app` and `{subdomain}/schedule` belong to the platform,
 * so a page titled "Schedule" starts at `schedule-2`. So is an id-shaped base
 * (a title that is a uuid): the site reads `/{segment}` slug first, so that
 * slug would take the address of the page whose id it is. Such a title starts
 * at `{uuid}-2`. Both are `isUsableSitePageSlug`, the rule site links read.
 *
 * `keep` is a slug the page already holds elsewhere: an imported page's
 * slug in its source classroom. It goes first, so the copy keeps its address
 * (`{subdomain}/{slug}`) wherever the target leaves it free, and only a taken
 * one falls back to the title's candidates. A title can differ from the slug
 * it was created with (a renamed page keeps its slug), so without it a copy
 * of a renamed page got a new address. Empty, reserved or id-shaped, it is not
 * offered.
 *
 * `avoid` holds the slugs the other pages of the same import keep. The title's
 * candidates in it go last, so a page that falls back never takes the address
 * a page imported after it would keep. Last rather than dropped: a title whose
 * every other candidate is taken still gets one, as it did before.
 */
export function pageSlugCandidates(title: string, { keep, avoid }: PageSlugOptions = {}): string[] {
  const kept = isUsableSitePageSlug(keep) ? keep : null;
  const base = titleToIdentifier(title);
  const fromTitle: string[] = [];
  if (base) {
    if (isUsableSitePageSlug(base)) fromTitle.push(base);
    for (let n = 2; n <= PAGE_SLUG_MAX_SUFFIX; n++) fromTitle.push(`${base}-${n}`);
  }
  const rest = fromTitle.filter(slug => slug !== kept);
  const ordered = avoid
    ? [...rest.filter(slug => !avoid.has(slug)), ...rest.filter(slug => avoid.has(slug))]
    : rest;
  return kept ? [kept, ...ordered] : ordered;
}

/** What an import passes to the slug walker: see `pageSlugCandidates`. */
export interface PageSlugOptions {
  keep?: string | null;
  avoid?: ReadonlySet<string>;
}

const CREATE_INCLUDE = {
  classroom: {
    include: {
      git_organization: true,
    },
  },
  creator: { select: USER_PUBLIC_SELECT },
  links: {
    include: {
      repository: true,
      assignment: true,
    },
  },
} satisfies Prisma.PageInclude;

/**
 * Run `write` with the first page slug this classroom does not already hold.
 *
 * Insert-and-catch, never scan-then-insert: a uniqueness check followed by an
 * insert is two statements with a gap between them, and two admins creating
 * "Lab 1" at once both read "free" before either writes. The index is the only
 * authority; a P2002 on it is the signal to try the next candidate.
 *
 * `write` receives `null` when the title has no slug-usable characters and MUST
 * store it as such — never ''. It performs the whole write, and must NOT run
 * inside an interactive `prisma.$transaction`: a P2002 raised in one aborts the
 * whole transaction (Postgres 25P02), so every remaining candidate would fail
 * with "current transaction is aborted". Same constraint, same reasoning as
 * `createWithUniqueClassroomSlug` in classroomSlug.ts.
 *
 * Callback-shaped rather than a create() wrapper so the import paths — which
 * write columns create() does not carry (width, menu_order, header_image_*) and
 * sometimes hold their own PrismaClient — get the identical allocation rule
 * instead of a second, drifting copy.
 *
 * `options.keep` is tried first (an import passes the source page's slug),
 * and the title's candidates in `options.avoid` go last: see
 * `pageSlugCandidates`. A taken one is walked past like any candidate.
 *
 * @throws an Error with `code = PAGE_SLUG_UNAVAILABLE` when every candidate is taken.
 */
export async function createWithUniquePageSlug<T>(
  title: string,
  write: (slug: string | null) => Promise<T>,
  options: PageSlugOptions = {}
): Promise<T> {
  const candidates = pageSlugCandidates(title, options);

  // Title with no usable characters (an emoji, punctuation), and nothing to
  // keep. NULL, not '': the page simply has no site URL and stays reachable
  // by id.
  if (candidates.length === 0) return write(null);

  for (const candidate of candidates) {
    try {
      return await write(candidate);
    } catch (error: unknown) {
      // A duplicate TITLE (the other composite unique on this table) is the
      // caller's problem and propagates untouched.
      if (!isPageSlugConflict(error)) throw error;
    }
  }

  // Only the kept slug was on offer and it is taken: the title gives no slug,
  // so the page gets none, as it would have with nothing to keep.
  if (!titleToIdentifier(title)) return write(null);

  throw Object.assign(
    new Error(
      `No free page slug for "${title}" — all ${candidates.length} candidates are taken. Choose a different title.`
    ),
    { code: PAGE_SLUG_UNAVAILABLE }
  );
}

/**
 * Create a new page, taking the first free slug.
 */
export async function create(values: Prisma.PageUncheckedCreateInput) {
  // Explicitly exclude id - Prisma will auto-generate with uuid()
  // `slug` is likewise never taken from the caller: it is derived here so every
  // creation path (web, import, MCP) produces the same address for a title.
  const { id: _id, slug: _slug, ...safeValues } = values;

  await assertCanCreateContent(safeValues.classroom_id, 'pages');

  const data = {
    classroom_id: safeValues.classroom_id,
    title: safeValues.title,
    content_path: safeValues.content_path,
    created_by: safeValues.created_by,
    is_draft: safeValues.is_draft ?? true,
    is_public: safeValues.is_public ?? false,
    show_in_student_menu: safeValues.show_in_student_menu ?? false,
  };

  return withLogins(
    await createWithUniquePageSlug(safeValues.title, slug =>
      getPrisma().page.create({ data: { ...data, slug }, include: CREATE_INCLUDE })
    )
  );
}

// ─── Create-page choreography (extract-first, plan §5.2 gap 2) ──────────────
// The full "create a page" operation is: ensure the shared per-classroom
// content repo exists on GitHub → upload the page folder's files (always a
// content.json, plus any imported assets) → create the DB row → optionally link
// it to a repository → refresh the content manifest. This used to be
// duplicated in admin.$class.pages.new/route.tsx and api.pages.batch/route.ts;
// both now call createPage()/ensureContentRepo() below.

/**
 * Content-repo folder for a page title: `pages/{slug}`.
 * NOTE: this slug is the CONTENT PATH slug (route-identical regex) — distinct
 * from the DB `slug` column, which uses titleToIdentifier.
 */
export function pageContentPath(title: string): string {
  return `pages/${contentSlug(title) || EMPTY_SLUG_FALLBACK}`;
}

/**
 * The folder name for a title with no slug characters at all ("!!!", "第一课"),
 * which would otherwise be `pages/` — the whole pages folder.
 */
const EMPTY_SLUG_FALLBACK = 'page';

function contentSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * `pageContentPath`, made unique for a title with no slug characters: the
 * first of `pages/page`, `pages/page-2`, … no page in the classroom uses. A
 * title that does have a slug keeps `pageContentPath` exactly; a collision
 * there is refused by `createPage`, as before.
 */
export async function freePageContentPath(classroomId: string, title: string): Promise<string> {
  if (contentSlug(title)) return pageContentPath(title);

  const rows = await getPrisma().page.findMany({
    where: {
      classroom_id: classroomId,
      content_path: { startsWith: `pages/${EMPTY_SLUG_FALLBACK}` },
    },
    select: { content_path: true },
  });
  const taken = new Set(rows.map((row: { content_path: string }) => row.content_path));
  for (let n = 1; ; n++) {
    const candidate = `pages/${EMPTY_SLUG_FALLBACK}${n === 1 ? '' : `-${n}`}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Initial index.html content for a blank page (web "Create Blank" flow). */
export function generatePageTemplate(_title: string): string {
  return `Add your content here...\n`;
}

/** A file to commit alongside the page's content.json (import-flow assets). */
export interface PageFileUpload {
  path: string;
  content: string;
  encoding: 'utf-8' | 'base64';
}

/** Error `code` set when a new page's derived content path is already taken. */
export const PAGE_CONTENT_PATH_CONFLICT = 'PAGE_CONTENT_PATH_CONFLICT';

/** Load the classroom and its content-repo coordinates, or throw. */
async function resolveContentRepo(classroomId: string) {
  const classroom = await getPrisma().classroom.findUnique({
    where: { id: classroomId },
    include: { git_organization: true },
  });
  if (!classroom) {
    throw new Error('Classroom not found');
  }
  const gitOrgLogin = classroom.git_organization?.login;
  if (!gitOrgLogin) {
    throw new Error('Git organization not configured');
  }
  if (!classroom.content_repo) {
    throw new Error('Classroom content repo not configured');
  }
  // Stored, user-editable repo name — never re-derived from org + namespace.
  return {
    classroom,
    gitOrgLogin,
    repoName: classroom.content_repo,
  };
}

type ContentRepoContext = Awaited<ReturnType<typeof resolveContentRepo>>;

/**
 * Best-effort deletion of the singleton preview branch for a content path.
 * 404/422 (branch absent) is the common case and silent; any other failure is
 * loud but non-fatal — callers proceed either way.
 */
async function deletePreviewBranchBestEffort({
  orgLogin,
  repo,
  contentPath,
  context,
}: {
  orgLogin: string;
  repo: string;
  contentPath: string;
  context: string;
}): Promise<void> {
  const branch = previewBranchName(contentPath);
  try {
    await ContentService.deleteBranch({ orgLogin, repo, branch });
    console.warn(`[page.service] Deleted preview branch ${branch} (${context})`);
  } catch (error: unknown) {
    const status = (error as { status?: number }).status;
    if (status === 404 || status === 422) return; // already absent
    console.error(`[page.service] Failed to delete preview branch ${branch} (${context}):`, error);
  }
}

/** Returns whether this call created the repository (false: it was there already). */
async function ensureContentRepoExists({
  classroom,
  gitOrgLogin,
  repoName,
}: ContentRepoContext): Promise<boolean> {
  // Where the content project lives: the org on Github, the classroom's own
  // subgroup on GitLab (next to its student projects).
  const contentOwner =
    classroom.git_organization?.provider === 'GITLAB' && classroom.git_namespace
      ? classroom.git_namespace
      : gitOrgLogin;
  const gitProvider = getGitProvider(classroom.git_organization!);
  const repoExists = await gitProvider.repositoryExists(contentOwner, repoName);
  if (!repoExists) {
    try {
      await gitProvider.createContentRepository(
        contentOwner,
        repoName,
        `Course content for ${classroom.name || gitOrgLogin}`,
        // A Gitlab content project is always private: only the delivery
        // layer and the authenticated proxy read it, never a public raw URL.
        classroom.git_organization?.provider === 'GITLAB' ||
          shouldCreatePrivateContentRepo(classroom)
      );

      // Give GitHub a moment to initialize the repo
      await new Promise(resolve => setTimeout(resolve, 2000));
    } catch (repoError) {
      const isGitLab = classroom.git_organization?.provider === 'GITLAB';
      console.error('Failed to create content repository:', repoError);
      throw new Error(
        isGitLab
          ? 'Failed to create the Gitlab content repository. Please check your Gitlab group permissions'
          : 'Failed to create GitHub repository. Please check your GitHub organization permissions'
      );
    }
  }

  // Gitlab has no org-wide webhook on the free plan, so the content project
  // gets its own push hook: edits made outside Classmoji refresh the asset map
  // the way the Github App's push events do. Checked on every call (it is
  // idempotent) so a project created before the hook existed picks it up.
  if (classroom.git_organization?.provider === 'GITLAB') {
    const url = gitlabInstanceService.webhookUrl();
    const secret = gitlabInstanceService.webhookSecret(
      classroom.git_organization.gitlab_instance_id
    );
    if (url && secret) {
      try {
        await (gitProvider as GitLabProvider).ensureProjectPushHook(
          contentOwner,
          repoName,
          url,
          secret
        );
      } catch (error: unknown) {
        console.error('Failed to register the content project push hook:', error);
        reportError(error, { surface: 'page.gitlab_push_hook' });
      }
    }
  }

  // No GitHub Pages, ever. The delivery layer serves content for gated
  // classrooms, and legacy ones read through raw URLs / the authenticated
  // proxy. GitHub Pages sites on OLD repos are the Phase 4 teardown's business.
  return !repoExists;
}

/**
 * Make sure the classroom's shared content repo exists on GitHub (creating it
 * when missing). Idempotent. `created` says whether this call made it.
 */
export async function ensureContentRepo(classroomId: string) {
  const ctx = await resolveContentRepo(classroomId);
  const created = await ensureContentRepoExists(ctx);
  return { repoName: ctx.repoName, created };
}

/**
 * The `content.json` a page created from converted HTML is committed with.
 *
 * The blocks come from the `page-import-convert` task (`pageImport.service`),
 * the legacy-page converter run on Trigger.dev. Written in exactly the bytes a
 * save would produce (`preparePageContent`): every signed URL of ours turned
 * back into the reference behind it — `html` from an agent can carry the
 * display URLs it was shown — and the block structure normalized. No cover:
 * `coverImage: null` also skips the save path's re-read of a file that does not
 * exist yet.
 *
 * Image references follow `uploadPageAsset`: an absolute URL into this repo
 * that names one of `files` is stored as its bare repo path when the classroom
 * is served signed, and as it came otherwise (see `storeCommittedAssetPaths`).
 */
async function contentJsonFromBlocks({
  ctx,
  title,
  contentPath,
  blocks: converted,
  files,
}: {
  ctx: ContentRepoContext;
  title: string;
  contentPath: string;
  blocks: unknown[];
  files: PageFileUpload[];
}): Promise<string> {
  const blocks = storeCommittedAssetPaths(converted, {
    login: ctx.gitOrgLogin,
    repo: ctx.repoName,
    committedPaths: new Set(files.map(file => file.path)),
    storeRepoPaths: canServeSignedContent(ctx.classroom),
  });
  const prepared = await preparePageContent(
    {
      title,
      content_path: contentPath,
      classroom: {
        ...ctx.classroom,
        content_repo: ctx.repoName,
        content_delivery_enabled: ctx.classroom.content_delivery_enabled === true,
      },
    },
    blocks,
    { coverImage: null }
  );
  return prepared.content;
}

/**
 * The checks `createPage` runs before it writes anything, on their own: the
 * plan's page limit, the content path the title maps to (refused when a page
 * already uses it, which also catches a repeated title), and a link target
 * outside the classroom. Same errors, messages and codes as `createPage`.
 *
 * The import callers (web single and batch import, MCP `page_create` with
 * `html`) run it BEFORE they spend a Trigger run on the conversion, so a page
 * that would be refused anyway is refused at once. `createPage` runs it again.
 *
 * @returns The content path the page will be created at.
 */
export async function preflightCreatePage({
  classroomId,
  title,
  linkRepositoryId = null,
}: {
  classroomId: string;
  title: string;
  linkRepositoryId?: string | null;
}): Promise<{ contentPath: string }> {
  // create() checks the limit again at the insert; that is the guard for
  // callers that skip this function.
  await assertCanCreateContent(classroomId, 'pages');

  const contentPath = await freePageContentPath(classroomId, title);

  // Distinct titles can normalize to the SAME content path ("Lab 1" and
  // "Lab-1" → pages/lab-1), and content_path carries no unique constraint —
  // only [classroom_id, title] does. An unchecked create would overwrite the
  // existing folder's committed content on GitHub before the DB create ever
  // ran (and same-title dups clobbered GitHub before failing on P2002).
  // Refuse BEFORE any GitHub write.
  const collision = await findByContentPath(classroomId, contentPath, {
    includeClassroom: false,
  });
  if (collision) {
    throw Object.assign(
      new Error(
        `A page already uses the content path '${contentPath}' (existing page: "${collision.title}"). Choose a title that maps to a different URL path.`
      ),
      { code: PAGE_CONTENT_PATH_CONFLICT }
    );
  }

  // The link is made last, after the commit and the row; a target that would
  // be refused then is refused here, before anything is written.
  if (linkRepositoryId) {
    await assertLinkTargetsInClassroom(classroomId, { repositoryId: linkRepositoryId });
  }

  return { contentPath };
}

/**
 * Orchestrated page creation: content-repo folder + content.json (+ any extra
 * files) on GitHub, DB row, optional repository link, manifest refresh.
 *
 * Every page is created with a `content.json`. Live editing, the granular
 * content tools and the block editor all need one, and a page created as bare
 * `index.html` stays a legacy page until someone converts it.
 *
 * @param blocks Initial content as page blocks, already converted by the
 *               caller (`pageImport.convertMarkdown` / `convertHtml`, the
 *               `page-import-convert` task: a markdown import, MCP
 *               `page_create`'s `html`). Committed as content.json ONLY — no
 *               index.html. Omitted: a blank page.
 * @param files  Extra files to commit in the same batch (full repo paths,
 *               e.g. `pages/{slug}/assets/foo.png`) — the import flow's images.
 * @param ensureRepo  Skip the exists/create check when the caller already ran
 *                    ensureContentRepo (batch import).
 * @param commitMessage  Override the default commit message
 *                       (`Create page: {title}` / `Import page: {title}`).
 */
export async function createPage({
  classroomId,
  title,
  blocks,
  files = [],
  createdBy,
  linkRepositoryId = null,
  ensureRepo = true,
  commitMessage,
}: {
  classroomId: string;
  title: string;
  blocks?: unknown[];
  files?: PageFileUpload[];
  createdBy: string;
  linkRepositoryId?: string | null;
  ensureRepo?: boolean;
  commitMessage?: string;
}) {
  // Before any Github write, so a refused page leaves nothing in the repo.
  // Callers that convert first ran this already (before spending a run); it
  // runs again here because the classroom may have changed since.
  const { contentPath } = await preflightCreatePage({ classroomId, title, linkRepositoryId });

  const ctx = await resolveContentRepo(classroomId);

  // The callers that pass `files` placed them under this same
  // `freePageContentPath` (`<path>/assets/…`), so the page and its files agree.
  // Should the free path have moved since (another page took it), the page
  // would land away from its files: refused instead, before any write.
  if (files.some(file => !file.path.startsWith(`${contentPath}/`))) {
    throw Object.assign(
      new Error(
        `The page's files are not under its content path '${contentPath}'. Please try again.`
      ),
      { code: PAGE_CONTENT_PATH_CONFLICT }
    );
  }

  const jsonPath = `${contentPath}/content.json`;

  // Converted blocks become content.json HERE — before anything is written, so
  // a canonicalization that fails leaves no commit and no row behind. (The
  // conversion itself ran before this call, in the caller.)
  const htmlContentJson =
    blocks != null ? await contentJsonFromBlocks({ ctx, title, contentPath, blocks, files }) : null;

  if (ensureRepo) {
    await ensureContentRepoExists(ctx);
  }

  // Slug-reuse retarget guard: a preview branch left over from a previously
  // deleted page at the same content path would make this new page appear to
  // have pending (stale) edits — clear it before the first write.
  await deletePreviewBranchBestEffort({
    orgLogin: ctx.gitOrgLogin,
    repo: ctx.repoName,
    contentPath,
    context: 'stale preview from a reused slug, cleared before create',
  });

  const htmlPath = `${contentPath}/index.html`;

  // Every branch below records what it committed. `content.json` and
  // `index.html` are READ through the asset map now (see `fetchContentText`),
  // so a page created without rows is a page that renders as empty until the
  // push webhook lands — a fresh page, blank for a minute, on the one surface
  // where the author is watching.
  let written: Array<{ path: string; sha: string }> = [];

  /**
   * The TEXT bodies this create committed, by path.
   *
   * Kept so the search index can be fed from the bytes rather than fetched back
   * out of GitHub a second later. Only the page's own text files go in —
   * `files` on the import branch carries base64 for binary uploads, and those
   * are not documents. See the index enqueue after the DB row below.
   */
  const bodies = new Map<string, string>();

  if (files.length > 0) {
    // Import flow: assets + content.json in a single batch commit. No HTML
    // here means a blank page that still carries files.
    try {
      const pageJson = htmlContentJson ?? blankPageContentJson();
      bodies.set(jsonPath, pageJson);
      const result = await ContentService.uploadBatch({
        gitOrganization: ctx.classroom.git_organization!,
        repo: ctx.repoName,
        files: [...files, { path: jsonPath, content: pageJson, encoding: 'utf-8' }],
        branch: 'main',
        message: commitMessage ?? `Import page: ${title}`,
      });
      written = result.files;
    } catch (uploadError) {
      console.error('Failed to upload files to GitHub:', uploadError);
      throw new Error(
        `Failed to upload files to GitHub: ${uploadError instanceof Error ? uploadError.message : String(uploadError)}`,
        { cause: uploadError }
      );
    }
  } else if (htmlContentJson != null) {
    // Import/markdown flow without extra assets: single-file commit.
    try {
      bodies.set(jsonPath, htmlContentJson);
      const result = await ContentService.put({
        gitOrganization: ctx.classroom.git_organization!,
        repo: ctx.repoName,
        path: jsonPath,
        content: htmlContentJson,
        message: commitMessage ?? `Create page: ${title}`,
      });
      written = [{ path: jsonPath, sha: result.sha }];
    } catch (uploadError) {
      console.error('Failed to upload file to GitHub:', uploadError);
      throw new Error(
        `Failed to upload file to GitHub: ${uploadError instanceof Error ? uploadError.message : String(uploadError)}`,
        { cause: uploadError }
      );
    }
  } else {
    // Blank flow: index.html (kept for URL/manifest stability) + a blank
    // BlockNote content.json wrapper in ONE commit, so fresh pages are
    // json-first for the granular content tools from birth.
    try {
      const indexHtml = generatePageTemplate(title);
      const blankJson = blankPageContentJson();
      bodies.set(htmlPath, indexHtml);
      bodies.set(jsonPath, blankJson);
      const result = await ContentService.uploadBatch({
        gitOrganization: ctx.classroom.git_organization!,
        repo: ctx.repoName,
        files: [
          { path: htmlPath, content: indexHtml, encoding: 'utf-8' },
          { path: jsonPath, content: blankJson, encoding: 'utf-8' },
        ],
        branch: 'main',
        message: commitMessage ?? `Create page: ${title}`,
      });
      written = result.files;
    } catch (uploadError) {
      console.error('Failed to upload files to GitHub:', uploadError);
      throw new Error(
        `Failed to upload files to GitHub: ${uploadError instanceof Error ? uploadError.message : String(uploadError)}`,
        { cause: uploadError }
      );
    }
  }

  // Never throws, and its failure is not this caller's problem: the files are
  // already committed, and the next sync writes the same rows.
  //
  // No sizes: the import branch's `files` carry base64 for binary uploads, so a
  // byte length taken here would be the encoding's, not the file's — and a
  // wrong size overwrites a right one a tree sync measured. Omitted rather than
  // guessed; the next full sync fills the column in.
  await recordContentAssets(
    ctx.classroom.id,
    written.map(file => ({ path: file.path, sha: file.sha }))
  );

  try {
    const page = await create({
      classroom_id: ctx.classroom.id,
      title,
      content_path: contentPath,
      created_by: createdBy,
    });

    // Link to repository if specified (batch import)
    if (linkRepositoryId) {
      await linkPage(page.id, { repositoryId: linkRepositoryId });
    }

    // Update manifest after creating page
    await contentManifestService.saveManifest(ctx.classroom.id);

    // Feed the search index, from the bytes this create committed.
    //
    // HERE rather than beside `recordContentAssets` above, which is where the
    // low-level asset recorder sits: a `content_index` row is keyed on the PAGE
    // id, and the page does not exist until `create()` returns. Enqueued from
    // the asset recorder it would resolve nothing and index nothing, on the one
    // path where a brand-new document most needs to become findable.
    //
    // `content.json` — every branch writes one now — with the legacy
    // `index.html` kept as the fallback, the same precedence the reader uses.
    // Not awaited; `indexOneFile` never rejects.
    const canonicalPath = bodies.has(jsonPath) ? jsonPath : htmlPath;
    const canonicalSha = written.find(file => file.path === canonicalPath)?.sha;
    const canonicalBody = bodies.get(canonicalPath);
    if (canonicalSha && canonicalBody !== undefined) {
      void indexOneFile({
        classroomId: ctx.classroom.id,
        path: canonicalPath,
        sha: canonicalSha,
        body: canonicalBody,
        docHint: { kind: 'page', id: page.id, title },
      });
    }

    // The lexicon terms the new page marks, from the content.json it
    // committed. Never throws, so it cannot fail the create.
    await recordTermUsesFromContent({
      classroomId: ctx.classroom.id,
      pageId: page.id,
      content: bodies.get(jsonPath),
    });

    return page;
  } catch (dbError) {
    console.error('Failed to save page to database:', dbError);
    throw new Error(
      `Page created in GitHub but failed to save to database: ${dbError instanceof Error ? dbError.message : String(dbError)}`,
      { cause: dbError }
    );
  }
}

/**
 * Find a page by ID
 */
export async function findById(pageId: string, options: PageQueryOptions = {}) {
  const page = await getPrisma().page.findUnique({
    where: { id: pageId },
    include: {
      classroom:
        (options.includeClassroom ?? true)
          ? {
              include: {
                git_organization: true,
              },
            }
          : false,
      creator: (options.includeCreator ?? false) ? { select: USER_PUBLIC_SELECT } : false,
      links:
        (options.includeLinks ?? false)
          ? {
              include: {
                repository: true,
                assignment: true,
              },
            }
          : false,
    },
  });

  return withLogins(page);
}

/**
 * Find all pages for a classroom
 */
export async function findByClassroomId(classroomId: string, options: PageQueryOptions = {}) {
  const pages = await getPrisma().page.findMany({
    where: {
      classroom_id: classroomId,
    },
    include: {
      classroom:
        (options.includeClassroom ?? false)
          ? {
              include: {
                git_organization: true,
              },
            }
          : false,
      creator: (options.includeCreator ?? true) ? { select: USER_PUBLIC_SELECT } : false,
      links:
        (options.includeLinks ?? false)
          ? {
              include: {
                repository: true,
                assignment: true,
              },
            }
          : false,
    },
    orderBy: {
      created_at: 'desc',
    },
  });

  return withLogins(pages);
}

/**
 * Find pages linked to a repository
 */
export async function findByRepository(repositoryId: string) {
  const pageLinks = await getPrisma().pageLink.findMany({
    where: {
      repository_id: repositoryId,
    },
    include: {
      page: {
        include: {
          classroom: {
            include: {
              git_organization: true,
            },
          },
          creator: { select: USER_PUBLIC_SELECT },
        },
      },
    },
    orderBy: {
      order: 'asc',
    },
  });

  return withLogins(pageLinks.map(link => ({ ...link.page, linkOrder: link.order })));
}

/**
 * Find pages linked to an assignment
 */
export async function findByAssignment(assignmentId: string) {
  const pageLinks = await getPrisma().pageLink.findMany({
    where: {
      assignment_id: assignmentId,
    },
    include: {
      page: {
        include: {
          classroom: {
            include: {
              git_organization: true,
            },
          },
          creator: { select: USER_PUBLIC_SELECT },
        },
      },
    },
    orderBy: {
      order: 'asc',
    },
  });

  return withLogins(pageLinks.map(link => ({ ...link.page, linkOrder: link.order })));
}

/**
 * The first linked page of each assignment (lowest link order), in one query.
 * Keyed by assignment id; assignments with no linked page are absent. With
 * `classroomId`, only that classroom's pages count (links are not checked
 * against the classroom when they are written), so a valid link lower in the
 * order is still found. Each page carries `is_draft`, so a caller that must
 * not show a draft (the student-facing instructions screen) can treat its
 * pick as absent instead of silently falling through to a lower-order link —
 * a pin is a promise about one specific page, not "whichever page is
 * published", so this never substitutes a different, lower-priority link.
 *
 * Only an explicit pin (`order: -1`) is a real guarantee: with no pin, every
 * linked page sits at the column default `0` and the pick falls to
 * `created_at`, which several pages linked in the same save share (`syncContentLinks`'s
 * `createMany` writes them in one statement, so they share one `now()`). The
 * final `id` tiebreak below only keeps that case deterministic across reads —
 * it does not mean the "first" one is the teacher's intended page. A caller
 * that must promise a specific page needs the pin, not this fallback.
 */
export async function findFirstLinkedByAssignmentIds(
  assignmentIds: string[],
  { classroomId }: { classroomId?: string } = {}
) {
  const result: Record<string, { id: string; title: string; is_draft: boolean }> = {};
  if (assignmentIds.length === 0) return result;

  const pageFilter = classroomId ? { classroom_id: classroomId } : {};
  const pageLinks = await getPrisma().pageLink.findMany({
    where: {
      assignment_id: { in: assignmentIds },
      ...(Object.keys(pageFilter).length ? { page: pageFilter } : {}),
    },
    select: { assignment_id: true, page: { select: { id: true, title: true, is_draft: true } } },
    orderBy: LINKED_RESOURCE_ORDER_BY,
  });

  for (const link of pageLinks) {
    if (link.assignment_id && !result[link.assignment_id]) {
      result[link.assignment_id] = link.page;
    }
  }
  return result;
}

/**
 * Throw unless every given link target belongs to `classroomId`: the
 * repository by its own classroom, the assignment through its module (and its
 * repository, when it has one). A target in another classroom reads exactly
 * like one that does not exist.
 */
export async function assertLinkTargetsInClassroom(
  classroomId: string,
  { repositoryId, assignmentId }: { repositoryId?: string | null; assignmentId?: string | null }
): Promise<void> {
  if (repositoryId) {
    const repository = await getPrisma().repository.findFirst({
      where: { id: repositoryId, classroom_id: classroomId },
      select: { id: true },
    });
    if (!repository) throw new Error('Repository not found');
  }
  if (assignmentId) {
    const assignment = await getPrisma().assignment.findFirst({
      where: {
        id: assignmentId,
        module: { classroom_id: classroomId },
        OR: [{ repository_id: null }, { repository: { classroom_id: classroomId } }],
      },
      select: { id: true },
    });
    if (!assignment) throw new Error('Assignment not found');
  }
}

/**
 * Link a page to a repository or assignment — of the page's own classroom.
 */
export async function linkPage(
  pageId: string,
  {
    repositoryId,
    assignmentId,
    order = 0,
  }: { repositoryId?: string; assignmentId?: string; order?: number }
) {
  const page = await getPrisma().page.findUnique({
    where: { id: pageId },
    select: { classroom_id: true },
  });
  if (!page) throw new Error('Page not found');
  await assertLinkTargetsInClassroom(page.classroom_id, { repositoryId, assignmentId });

  const link = await getPrisma().pageLink.create({
    data: {
      page_id: pageId,
      repository_id: repositoryId || null,
      assignment_id: assignmentId || null,
      order,
    },
    include: {
      page: true,
      repository: true,
      assignment: true,
    },
  });

  return link;
}

/**
 * Unlink a page from a repository or assignment
 */
export async function unlinkPage(
  pageId: string,
  { repositoryId, assignmentId }: { repositoryId?: string; assignmentId?: string }
) {
  const link = await getPrisma().pageLink.deleteMany({
    where: {
      page_id: pageId,
      repository_id: repositoryId || null,
      assignment_id: assignmentId || null,
    },
  });

  return link;
}

/**
 * Update a page
 */
export async function update(
  pageId: string,
  updates: Pick<Prisma.PageUncheckedUpdateInput, 'title' | 'content_path' | 'show_in_student_menu'>
) {
  const page = await getPrisma().page.update({
    where: { id: pageId },
    data: {
      title: updates.title,
      content_path: updates.content_path,
      show_in_student_menu: updates.show_in_student_menu,
      updated_at: new Date(),
    },
    include: {
      classroom: {
        include: {
          git_organization: true,
        },
      },
      creator: { select: USER_PUBLIC_SELECT },
      links: {
        include: {
          repository: true,
          assignment: true,
        },
      },
    },
  });

  return withLogins(page);
}

/**
 * Delete a page (database only - for backwards compatibility)
 */
export async function deleteById(pageId: string) {
  const page = await getPrisma().page.delete({
    where: { id: pageId },
  });

  return page;
}

/**
 * Delete a page with full cleanup (GitHub + manifest)
 * @param {string} pageId - The page ID to delete
 * @returns {Promise<{success: boolean, page: Object}>}
 */
export async function deletePage(pageId: string) {
  // Get the page with classroom and git organization info
  const page = await getPrisma().page.findUnique({
    where: { id: pageId },
    include: {
      classroom: {
        include: { git_organization: true },
      },
    },
  });

  if (!page) {
    throw new Error('Page not found');
  }

  const classroomId = page.classroom_id;
  const gitOrgLogin = page.classroom?.git_organization?.login;

  // Delete from GitHub if configured
  if (gitOrgLogin && page.content_path) {
    const repoName = page.classroom.content_repo;

    try {
      await ContentService.deleteFolder({
        orgLogin: gitOrgLogin,
        repo: repoName,
        path: page.content_path,
        message: `Delete page: ${page.title}`,
      });
    } catch (error: unknown) {
      console.error('Failed to delete page content from GitHub:', error);
      // Continue with database deletion even if GitHub fails
    }

    // Forget the map rows too. The blobs are content-addressed and immutable,
    // so a surviving row keeps serving the deleted page's last bytes out of R2
    // — a deleted page that still renders, until the next sweep.
    await removeContentAssetFolder(classroomId, page.content_path);

    // Drop any pending preview branch alongside the folder — a stale
    // preview/<content_path> ref would retarget a future page reusing the slug.
    await deletePreviewBranchBestEffort({
      orgLogin: gitOrgLogin,
      repo: repoName,
      contentPath: page.content_path,
      context: 'page deleted',
    });
  }

  // Delete from database
  await getPrisma().page.delete({
    where: { id: pageId },
  });

  // Update the manifest
  try {
    await contentManifestService.saveManifest(classroomId);
  } catch (error: unknown) {
    console.error('Failed to update manifest after page deletion:', error);
  }

  return { success: true, page };
}

/**
 * Find a page by content path (for syllabus bot content references)
 */
export async function findByContentPath(
  classroomId: string,
  contentPath: string,
  options: PageQueryOptions = {}
) {
  const page = await getPrisma().page.findFirst({
    where: {
      classroom_id: classroomId,
      content_path: contentPath,
    },
    include: {
      classroom:
        (options.includeClassroom ?? true)
          ? {
              include: {
                git_organization: true,
              },
            }
          : false,
      creator: (options.includeCreator ?? false) ? { select: USER_PUBLIC_SELECT } : false,
      links:
        (options.includeLinks ?? false)
          ? {
              include: {
                repository: true,
                assignment: true,
              },
            }
          : false,
    },
  });

  return withLogins(page);
}

/** The metadata fields `quickUpdateRecorded` compares with the values they replace. */
const RECORDED_PAGE_FIELDS = [
  'title',
  'width',
  'is_draft',
  'is_public',
  'show_in_student_menu',
  'menu_order',
] as const;
type RecordedPageField = (typeof RECORDED_PAGE_FIELDS)[number];

/**
 * Options for `quickUpdateRecorded`'s transaction, the house values (GRADE_TX
 * in helper/index.ts): read committed, which lock-then-read relies on; up to
 * 5 s to get a pooled connection; up to 15 s for the transaction.
 */
const PAGE_UPDATE_TX = {
  isolationLevel: 'ReadCommitted' as Prisma.TransactionIsolationLevel,
  maxWait: 5_000,
  timeout: 15_000,
};

/**
 * `quickUpdate` of metadata fields (title, width, draft, public, student
 * menu), also answering which of them this write changed: the stored values
 * it replaced, read under the page row's lock in the write's own transaction,
 * compared with what it wrote. FOR NO KEY UPDATE, the lock a plain UPDATE of
 * these columns takes: it waits for another write of the page, not for an
 * open insert of a row that references it (a comment, a section tick). The
 * publish notification is decided from the same read, after the commit. An
 * unknown page throws as `quickUpdate` does.
 */
export async function quickUpdateRecorded(
  pageId: string,
  updates: Partial<Pick<Prisma.PageUncheckedUpdateInput, RecordedPageField>>
) {
  const { page, previous } = await getPrisma().$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM pages WHERE id = ${pageId} FOR NO KEY UPDATE`;
    const previous = await tx.page.findUnique({
      where: { id: pageId },
      select: {
        title: true,
        width: true,
        is_draft: true,
        is_public: true,
        show_in_student_menu: true,
        menu_order: true,
      },
    });
    const page = await tx.page.update({
      where: { id: pageId },
      data: { ...updates, updated_at: new Date() },
    });
    return { page, previous };
  }, PAGE_UPDATE_TX);
  const changedFields = RECORDED_PAGE_FIELDS.filter(
    field => field in updates && previous?.[field] !== page[field]
  );
  if (previous && previous.is_draft !== page.is_draft) await notifyPublishChange(page);
  return { page, changedFields };
}

/** Tell the class a page was published or unpublished (never throws). */
const notifyPublishChange = (page: {
  id: string;
  classroom_id: string;
  title: string;
  is_draft: boolean;
}) =>
  notificationService.runSafely('page publish notification', async () => {
    const studentIds = await notificationService.getStudentsInClassroom(page.classroom_id);
    await notificationService.createNotifications({
      type: page.is_draft ? 'PAGE_UNPUBLISHED' : 'PAGE_PUBLISHED',
      classroomId: page.classroom_id,
      recipientUserIds: studentIds,
      resourceType: 'page',
      resourceId: page.id,
      title: page.is_draft ? `Page unpublished: ${page.title}` : `Page published: ${page.title}`,
    });
  });

/**
 * Quick update for specific fields
 */
export async function quickUpdate(pageId: string, updates: Prisma.PageUncheckedUpdateInput) {
  const previous =
    'is_draft' in updates
      ? await getPrisma().page.findUnique({
          where: { id: pageId },
          select: { is_draft: true },
        })
      : null;

  const page = await getPrisma().page.update({
    where: { id: pageId },
    data: {
      ...updates,
      updated_at: new Date(),
    },
  });

  if (previous && previous.is_draft !== page.is_draft) await notifyPublishChange(page);

  return page;
}

/**
 * The page a classroom's student start page names, when students may land on
 * it: a page OF THAT CLASSROOM, in the student menu and published. Read with
 * every condition in the query, so another classroom's page is never read.
 * Null otherwise (the start page then falls back to the dashboard).
 */
export async function findStudentStartPage(classroomId: string, pageId: string) {
  return getPrisma().page.findFirst({
    where: { id: pageId, classroom_id: classroomId, show_in_student_menu: true, is_draft: false },
    select: { id: true },
  });
}

/**
 * Find pages that should appear in student menu
 */
export async function findForStudentMenu(classroomId: string) {
  return getPrisma().page.findMany({
    where: {
      classroom_id: classroomId,
      show_in_student_menu: true,
      is_draft: false, // Only show published pages
    },
    orderBy: [
      { menu_order: 'asc' }, // Null values go last
      { title: 'asc' }, // Then alphabetically
    ],
    select: {
      id: true,
      title: true,
      menu_order: true,
    },
  });
}

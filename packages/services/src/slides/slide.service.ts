/**
 * slide.service.ts — slide CRUD orchestration (content-tools plan §5/§7).
 *
 * Mirrors page.service's shape: findById with classroom+git_organization,
 * createSlide choreography (repo ensure → starter deck saveDeck → DB row →
 * manifest refresh), deleteSlide/getSlideDeleteInfo ported from
 * apps/slides/app/utils/slideService.server.ts.
 */

import getPrisma from '@classmoji/database';
import { isNativeOrg } from '@classmoji/utils';
import type { SlideKind } from '@classmoji/database/client';
import { uniqueViolationTarget } from '../classmoji/uniqueViolation.ts';
import { ContentService } from '../content/ContentService.ts';
import { recordForActor, type AuditActor, type ServiceAudit } from '../classmoji/audit.service.ts';
import { auditLabel } from '../classmoji/auditLabel.ts';
import { removeContentAssetFolder } from '../classmoji/contentAssets.service.ts';
import * as contentManifestService from '../classmoji/contentManifest.service.ts';
import { ensureContentRepo } from '../classmoji/page.service.ts';
import { assertCanCreateSlide } from '../classmoji/planLimits.ts';
import { mintSlideId, type IdGenerator } from './deckHtml.ts';
import { previewBranchName, saveDeck } from './slideContent.service.ts';
import { isDeckSlide, isMediaBackedFileSlide, SlideKindError } from './slideSource.ts';
import type { DeckJson } from './deckTypes.ts';

const THEMES_FOLDER = '.slidesthemes';

/** Whether Classmoji can reach this org's content: a Github install, a Gitlab connection, or a git-less store. */
function isConnectedGitOrg(
  org:
    | {
        provider?: string | null;
        github_installation_id?: string | null;
        gitlab_connection_id?: string | null;
        access_token?: string | null;
      }
    | null
    | undefined
): boolean {
  if (!org) return false;
  // A git-less classroom's content is in its own store, always reachable.
  if (isNativeOrg(org)) return true;
  if (org.provider === 'GITLAB') return Boolean(org.gitlab_connection_id || org.access_token);
  return Boolean(org.github_installation_id);
}

interface SlideQueryOptions {
  includeClassroom?: boolean;
  includeCreator?: boolean;
  includeLinks?: boolean;
}

/** Error `code` set when a new slide's derived content path is already taken. */
export const SLIDE_CONTENT_PATH_CONFLICT = 'SLIDE_CONTENT_PATH_CONFLICT';

/**
 * The unique index a colliding slide slug violates, and the field set Prisma
 * reports for it.
 *
 * `slides` carries ONE composite unique — [classroom_id, slug] — so a bare
 * `code === 'P2002'` test would be right today and wrong the moment a second
 * one is added. Matching is EXACT on the field set, the same shape (and for the
 * same reasons) as `isPageSlugConflict` in page.service.ts: Prisma does not pin
 * `meta.target`, which arrives as an array of field names, the raw constraint
 * name, or that name inside a one-element array depending on driver and version.
 */
const SLIDE_SLUG_INDEX_NAME = 'slides_classroom_id_slug_key';
const SLIDE_SLUG_FIELD_SET = 'classroom_id,slug';

/** Is this error a unique violation on the slide (classroom_id, slug) index? */
export function isSlideSlugConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ((error as { code?: unknown }).code !== 'P2002') return false;

  const raw = uniqueViolationTarget(error);
  const tokens = (Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [])
    .map(token => String(token).trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return false;
  if (tokens.length === 1 && tokens[0] === SLIDE_SLUG_INDEX_NAME) return true;
  return [...tokens].sort().join(',') === SLIDE_SLUG_FIELD_SET;
}

/**
 * The one refusal a taken content path gets, wherever it is discovered.
 *
 * `prepareSlideCreate` finds it with a read, and the insert finds it with a
 * unique violation when two creates race past that read — a real window, since
 * the read and the write are not one transaction and a deck create does a
 * GitHub round trip in between. Both must say the same thing: the routes, the
 * MCP tool and the slides app all branch on this `code`, and a raw P2002
 * reaching them is an opaque 500 for what is a retitle-and-retry.
 */
export function slideContentPathConflict(contentPath: string, existingTitle?: string): Error {
  return Object.assign(
    new Error(
      `A slide already uses the content path '${contentPath}'` +
        (existingTitle ? ` (existing slide: "${existingTitle}")` : '') +
        '. Choose a title that maps to a different URL path.'
    ),
    { code: SLIDE_CONTENT_PATH_CONFLICT }
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Lookup
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Find a slide by ID (mirrors page.service.findById — classroom with
 * git_organization included by default).
 */
export async function findById(slideId: string, options: SlideQueryOptions = {}) {
  const slide = await getPrisma().slide.findUnique({
    where: { id: slideId },
    include: {
      classroom:
        (options.includeClassroom ?? true)
          ? {
              include: {
                git_organization: true,
              },
            }
          : false,
      creator: options.includeCreator ?? false,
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

  return slide;
}

/**
 * List a classroom's slide decks, newest-updated first (mirrors the web list
 * loaders: admin.$class.slides shows everything, the student/assistant route
 * filters to published — pass includeDrafts accordingly).
 */
export async function findByClassroomId(
  classroomId: string,
  { includeDrafts = false }: { includeDrafts?: boolean } = {}
) {
  return getPrisma().slide.findMany({
    where: {
      classroom_id: classroomId,
      ...(includeDrafts ? {} : { is_draft: false }),
    },
    orderBy: { updated_at: 'desc' },
  });
}

/** Metadata fields the quick metadata update accepts (content is saveDeck's job). */
export interface SlideMetadataUpdate {
  title?: string;
  is_draft?: boolean;
  is_public?: boolean;
  allow_team_edit?: boolean;
  show_speaker_notes?: boolean;
}

/**
 * Metadata-only update (page.service.quickUpdate's slide twin). Title changes
 * do NOT touch slug/content_path — those are set once at creation (renaming
 * the content folder would break the CDN URL and any student links).
 *
 * Two of the five fields are DECK-ONLY and are refused for a file or a link.
 * `allow_team_edit` grants write access to an editor a non-deck has no route to
 * open, and `show_speaker_notes` describes notes only a deck can carry — so
 * both would be settings that read as active and do nothing, which is the shape
 * a permission bug hides in. The UI disables the toggles; this is what makes
 * that refusal real rather than cosmetic.
 */
export async function updateSlide(slideId: string, data: SlideMetadataUpdate) {
  if (data.allow_team_edit !== undefined || data.show_speaker_notes !== undefined) {
    const current = await getPrisma().slide.findUnique({
      where: { id: slideId },
      select: { kind: true },
    });
    if (current && !isDeckSlide(current)) {
      throw new SlideKindError('Team editing and speaker notes are deck-only settings.');
    }
  }

  const slide = await getPrisma().slide.update({
    where: { id: slideId },
    data: { ...data, updated_at: new Date() },
  });

  // Titles surface in the content manifest — refresh it after a title change
  // (non-fatal on failure, mirroring createSlide/deleteSlide).
  if (data.title !== undefined) {
    try {
      await contentManifestService.saveManifest(slide.classroom_id);
    } catch (error: unknown) {
      console.error('Failed to update manifest after slide title change:', error);
    }
  }

  return slide;
}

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
    console.warn(`[slide.service] Deleted preview branch ${branch} (${context})`);
  } catch (error: unknown) {
    const status = (error as { status?: number }).status;
    if (status === 404 || status === 422) return; // already absent
    console.error(`[slide.service] Failed to delete preview branch ${branch} (${context}):`, error);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Create
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Content-repo slug for a slide title (route-identical computation from
 * $classroomSlug.new). Content path is `slides/{slug}`.
 */
export function slideSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function slideContentPath(title: string): string {
  return `slides/${slideSlug(title)}`;
}

function escapeStarterHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * The starter deck's seeded customCss — exactly the inline <style> content the
 * legacy starter template carried (slideHelpers.server.ts). Seeded because the
 * generator emits NO implicit styles.
 */
export const STARTER_CUSTOM_CSS = `
    .reveal h1, .reveal h2, .reveal h3 { color: #333; }
    .reveal .slides section { text-align: left; }
    .reveal pre { width: 100%; }
    .reveal code { background: #f5f5f5; padding: 2px 6px; border-radius: 4px; }
  `;

/**
 * Canonical starter deck: 4 slides matching the legacy starter template's
 * content, config center:false, monokai code theme, starter customCss seeded.
 */
export function starterDeck(title: string, idGen: IdGenerator = mintSlideId): DeckJson {
  const escapedTitle = escapeStarterHtml(title);
  return {
    version: 1,
    theme: 'white',
    codeTheme: 'monokai',
    config: { center: false },
    customCss: STARTER_CUSTOM_CSS,
    slides: [
      { id: idGen(), html: `<h1>${escapedTitle}</h1>` },
      { id: idGen(), html: '<h2>Slide 2</h2>\n<p>Add your content here...</p>' },
      {
        id: idGen(),
        html:
          '<h2>Code Example</h2>\n<pre><code class="language-javascript">// Your code here\n' +
          'function example() {\n  return "Hello, World!";\n}</code></pre>',
      },
      { id: idGen(), html: '<h2>Questions?</h2>' },
    ],
  };
}

/**
 * Build the DeckJson an editor save writes: the posted wrapper's parsed
 * fields (theme/codeTheme/slides) merged with the meta the thin editor
 * wrapper doesn't round-trip, carried from the CURRENT deck (plan §5.1,
 * review-hardened):
 * - an explicit theme change clears the paired dark theme (same for
 *   codeTheme) and drops starter-recognized customCss (exact match) so
 *   switching a starter deck to a dark theme doesn't keep #333 headings;
 * - all other customCss, the Reveal config, and extraCss carry over verbatim.
 *
 * Pure — theme resolution (shared: URL lookup, white fallback) happens in the
 * caller BEFORE this runs; `theme` is the resolved value. Shared by the plain
 * save path and the semantic save-merge path (Phase 7.5 theirs-construction).
 */
export function buildEditorDeck({
  theme,
  codeTheme,
  slides,
  currentDeck,
}: {
  theme: string;
  codeTheme: string;
  slides: DeckJson['slides'];
  currentDeck: DeckJson | null;
}): DeckJson {
  const themeChanged = currentDeck != null && theme !== currentDeck.theme;
  const codeThemeChanged = currentDeck != null && codeTheme !== currentDeck.codeTheme;
  let customCss = currentDeck?.customCss;
  if (themeChanged && customCss === STARTER_CUSTOM_CSS) {
    customCss = undefined;
  }

  return {
    version: 1,
    theme,
    codeTheme,
    ...(!themeChanged && currentDeck?.themeDark ? { themeDark: currentDeck.themeDark } : {}),
    ...(!codeThemeChanged && currentDeck?.codeThemeDark
      ? { codeThemeDark: currentDeck.codeThemeDark }
      : {}),
    ...(currentDeck?.config ? { config: currentDeck.config } : {}),
    ...(customCss != null ? { customCss } : {}),
    ...(currentDeck?.extraCss ? { extraCss: currentDeck.extraCss } : {}),
    slides,
  };
}

/**
 * Everything a new slide of ANY kind has to settle before a byte is written:
 * the classroom is real and has a content repo, a deck fits under its plan's
 * slide limit (files and links are not counted, `assertCanCreateSlide`), the
 * title yields a slug, and nothing already owns that slug or content path.
 *
 * Shared by `createSlide` (deck), `createFileSlide` and `createLinkSlide`,
 * because the collision refusal is the part that MUST NOT drift: slug carries a
 * `[classroom_id, slug]` unique constraint and drives the content path, so a
 * kind that skipped this check could overwrite another slide's folder on GitHub
 * before the DB told it no.
 */
export async function prepareSlideCreate<Kind extends SlideKind>({
  classroomId,
  title,
  kind,
}: {
  classroomId: string;
  title: string;
  /**
   * What is being created. Required: the plan limit counts decks only. It comes
   * back in the result, and the caller writes THAT as the row's `kind`, so the
   * kind checked and the kind written are one value.
   */
  kind: Kind;
}) {
  const classroom = await getPrisma().classroom.findUnique({
    where: { id: classroomId },
    include: { git_organization: true },
  });
  if (!classroom) {
    throw new Error('Classroom not found');
  }
  if (!classroom.git_organization?.login) {
    throw new Error('Git organization not configured');
  }
  if (!classroom.content_repo) {
    throw new Error('Classroom content repo not configured');
  }

  await assertCanCreateSlide(classroomId, kind);

  const slug = slideSlug(title);
  if (!slug) {
    throw new Error('Title must contain at least one letter or number');
  }
  const contentPath = `slides/${slug}`;

  // Distinct titles can normalize to the same slug/content path; slug carries
  // a [classroom_id, slug] unique constraint and an unchecked create would
  // overwrite the existing folder on GitHub before the DB create failed.
  // Refuse BEFORE any GitHub write (mirrors page.service.createPage).
  const collision = await getPrisma().slide.findFirst({
    where: {
      classroom_id: classroomId,
      OR: [{ content_path: contentPath }, { slug }],
    },
  });
  if (collision) {
    throw slideContentPathConflict(contentPath, collision.title);
  }

  // `orgLogin`/`repo` are the checks above, in a form the caller can use: the
  // narrowing TypeScript did inside this function does not survive the return.
  return {
    classroom,
    orgLogin: classroom.git_organization.login,
    repo: classroom.content_repo,
    slug,
    contentPath,
    kind,
  };
}

/** The longest deck title an audit row records. */
const AUDIT_TITLE_MAX = 200;

/**
 * Orchestrated slide creation: content-path collision check → ensure the
 * shared content repo exists → starter deck via saveDeck (deck.json +
 * index.html in one commit) → DB row → manifest refresh.
 *
 * The new deck writes one audit row for `actor` (SLIDES / CREATE on it, its
 * `title`), once its row exists; `actor: null` writes none, and a refused
 * create writes none.
 */
export async function createSlide({
  classroomId,
  title,
  createdBy,
  idGen,
  actor,
}: {
  classroomId: string;
  title: string;
  createdBy: string;
  /** Injectable for tests. */
  idGen?: IdGenerator;
  actor: AuditActor | null;
}) {
  const { classroom, orgLogin, repo, slug, contentPath, kind } = await prepareSlideCreate({
    classroomId,
    title,
    kind: 'DECK',
  });

  await ensureContentRepo(classroomId);

  // Slug-reuse retarget guard: a preview branch left over from a previously
  // deleted deck at the same content path would make this new deck appear to
  // have pending (stale) edits — clear it before the first write.
  await deletePreviewBranchBestEffort({
    orgLogin,
    repo,
    contentPath,
    context: 'stale preview from a reused slug, cleared before create',
  });

  const deck = starterDeck(title, idGen);
  const { sha, commit, html } = await saveDeck({
    slide: { title, content_path: contentPath, classroom },
    deck,
    message: `Create slides: ${title}`,
  });

  // The collision check above is a READ, and the write is a separate statement
  // with a GitHub commit in between — a second create for the same title that
  // started in that window passed the same read and is inserting too. One of
  // them loses on the unique index, and it has to lose with the refusal the
  // read would have given it rather than a raw P2002.
  let slide;
  try {
    slide = await getPrisma().slide.create({
      data: {
        title,
        slug,
        content_path: contentPath,
        classroom_id: classroomId,
        created_by: createdBy,
        kind,
      },
    });
  } catch (error: unknown) {
    if (isSlideSlugConflict(error)) throw slideContentPathConflict(contentPath);
    throw error;
  }

  const audit: ServiceAudit = await recordForActor(actor, {
    classroomId,
    resourceType: 'SLIDES',
    resourceId: slide.id,
    action: 'CREATE',
    data: { title: auditLabel(title, AUDIT_TITLE_MAX) },
  });

  // Update manifest after creating the slide (non-fatal on failure).
  try {
    await contentManifestService.saveManifest(classroomId);
  } catch (error: unknown) {
    console.error('Failed to update manifest after slide creation:', error);
  }

  return { slide, deck, sha, commit, html, audit };
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared-theme detection (deck.json-first, index.html regex fallback)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Read the shared theme name for a slide folder: deck.json.theme first (the
 * source of truth once it exists), index.html data-theme regex fallback.
 */
async function readSharedThemeName({
  orgLogin,
  repo,
  contentPath,
}: {
  orgLogin: string;
  repo: string;
  contentPath: string;
}): Promise<string | null> {
  try {
    const deckFile = await ContentService.getContent({
      orgLogin,
      repo,
      path: `${contentPath}/deck.json`,
    });
    if (deckFile) {
      try {
        const deck = JSON.parse(deckFile.content) as { theme?: unknown };
        if (typeof deck?.theme === 'string') {
          // deck.json wins — a non-shared theme means no shared theme, even if
          // a stale index.html still says otherwise.
          return deck.theme.startsWith('shared:') ? deck.theme.slice('shared:'.length) : null;
        }
      } catch {
        // Malformed deck.json — fall through to the html fallback.
      }
    }
    const htmlFile = await ContentService.getContent({
      orgLogin,
      repo,
      path: `${contentPath}/index.html`,
    });
    if (htmlFile) {
      const themeMatch = htmlFile.content.match(/data-theme="shared:([^"]+)"/);
      return themeMatch ? themeMatch[1] : null;
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Could not read slide content at ${contentPath}:`, message);
  }
  return null;
}

/**
 * Count how many slides are using a specific shared theme.
 * Ported from apps/slides slideService.server.ts with deck.json-first reads.
 *
 * A shared theme lives in the content REPO, so the slides that could be using
 * it are exactly the slides of the classroom(s) pointing at that repo — keyed
 * on the stored `content_repo`. The org is part of the DB filter (repo names
 * are only unique within an org), not a post-filter in JS.
 */
export async function countSlidesUsingTheme(
  gitOrgLogin: string,
  contentRepo: string,
  themeName: string
): Promise<{ count: number; slides: Array<{ id: string; title: string }> }> {
  const gitOrg = await getPrisma().gitOrganization.findFirst({
    where: {
      login: gitOrgLogin,
      classrooms: { some: { content_repo: contentRepo } },
    },
  });
  if (!gitOrg || !isConnectedGitOrg(gitOrg)) {
    return { count: 0, slides: [] };
  }

  const orgSlides = await getPrisma().slide.findMany({
    where: {
      classroom: {
        content_repo: contentRepo,
        // Scoped to the org found above: a Github org and a Gitlab group can
        // share a login, and their slides must not be counted together.
        git_organization: { id: gitOrg.id },
      },
    },
    include: {
      classroom: {
        include: { git_organization: true },
      },
    },
  });

  const slidesUsingTheme: Array<{ id: string; title: string }> = [];

  for (const slide of orgSlides) {
    const slideTheme = await readSharedThemeName({
      orgLogin: gitOrgLogin,
      repo: contentRepo,
      contentPath: slide.content_path,
    });
    if (slideTheme === themeName) {
      slidesUsingTheme.push({ id: slide.id, title: slide.title });
    }
  }

  return { count: slidesUsingTheme.length, slides: slidesUsingTheme };
}

/**
 * Delete a shared theme's folder from the content repo.
 */
export async function deleteSharedTheme(
  gitOrgLogin: string,
  contentRepo: string,
  themeName: string
): Promise<void> {
  const gitOrg = await getPrisma().gitOrganization.findFirst({
    where: {
      login: gitOrgLogin,
      classrooms: { some: { content_repo: contentRepo } },
    },
  });
  if (!isConnectedGitOrg(gitOrg)) {
    throw new Error('Git organization not found');
  }

  await ContentService.deleteFolder({
    orgLogin: gitOrgLogin,
    repo: contentRepo,
    path: `${THEMES_FOLDER}/${themeName}`,
    message: `Delete shared theme: ${themeName}`,
  });

  // And the map rows. A theme folder is addressed by its TREE sha, so a
  // surviving row keeps a deleted theme resolvable and its css servable from
  // R2 long after the folder is gone.
  const classrooms = await getPrisma().classroom.findMany({
    where: { content_repo: contentRepo, git_organization: { login: gitOrgLogin } },
    select: { id: true },
  });
  await Promise.all(
    classrooms.map(classroom =>
      removeContentAssetFolder(classroom.id, `${THEMES_FOLDER}/${themeName}`)
    )
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Delete
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Literal-include lookup so Prisma statically types the nested
 * classroom.git_organization (the dynamic include in findById can't).
 */
async function loadSlideWithClassroom(slideId: string) {
  return getPrisma().slide.findUnique({
    where: { id: slideId },
    include: {
      classroom: {
        include: { git_organization: true },
      },
    },
  });
}

/**
 * Delete a slide and its content from GitHub.
 *
 * The deleted row writes one audit row for `actor` (SLIDES / DELETE on the
 * slide: its `title`, the `shared_theme` a deck used, and `theme_deleted`
 * when that theme went with it), once the row is gone; `actor: null` writes
 * none.
 */
export async function deleteSlide({
  slideId,
  deleteTheme = false,
  actor,
}: {
  slideId: string;
  deleteTheme?: boolean;
  actor: AuditActor | null;
}): Promise<{
  success: boolean;
  themeName: string | null;
  themeDeleted: boolean;
  otherSlidesUsingTheme: number;
  audit: ServiceAudit;
}> {
  const slide = await loadSlideWithClassroom(slideId);
  if (!slide) {
    throw new Error('Slide not found');
  }

  const gitOrgLogin = slide.classroom?.git_organization?.login;
  if (!gitOrgLogin) {
    throw new Error('Git organization not configured');
  }
  if (!isConnectedGitOrg(slide.classroom.git_organization)) {
    throw new Error('Git organization not connected');
  }

  const repoName = slide.classroom.content_repo;
  const isDeck = isDeckSlide(slide);
  // A LINK owns nothing in the repo — no folder was ever created for it, so
  // every GitHub call below would be a request whose only possible answer is a
  // 404 logged as an error on an otherwise clean delete. Neither does a FILE
  // whose document lives in the media store: it was never committed. (Its media
  // object stays — it is in the classroom's media library, and removing it from
  // there is a separate decision.) `media_id` wins over a `source_path`, as it
  // does for every reader — see `isMediaBackedFileSlide`.
  const ownsRepoContent = slide.kind !== 'LINK' && !isMediaBackedFileSlide(slide);

  // Check if this slide uses a shared theme (deck.json-first). Decks only: a
  // theme is something a deck's `deck.json` names, and a file slide's folder
  // has no deck.json to read.
  const themeName = isDeck
    ? await readSharedThemeName({
        orgLogin: gitOrgLogin,
        repo: repoName,
        contentPath: slide.content_path,
      })
    : null;
  let themeDeleted = false;
  let otherSlidesUsingTheme = 0;

  // Delete the slide content folder from GitHub.
  if (ownsRepoContent) {
    try {
      await ContentService.deleteFolder({
        orgLogin: gitOrgLogin,
        repo: repoName,
        path: slide.content_path,
        message: `Delete slide: ${slide.title}`,
      });
    } catch (error: unknown) {
      console.error('Failed to delete slide content from GitHub:', error);
      // Continue with database deletion even if GitHub fails.
    }
  }

  // Forget the map rows too. Blobs are content-addressed and immutable, so a
  // surviving row keeps serving the deleted deck's last index.html — or the
  // deleted FILE slide's document — out of R2, addressable by anyone still
  // holding a signed URL, until the next sweep.
  await removeContentAssetFolder(slide.classroom_id, slide.content_path);

  // Drop any pending preview branch alongside the folder — a stale
  // preview/<content_path> ref would retarget a future deck reusing the slug.
  // Deck-only: nothing else ever opens a preview branch.
  if (isDeck) {
    await deletePreviewBranchBestEffort({
      orgLogin: gitOrgLogin,
      repo: repoName,
      contentPath: slide.content_path,
      context: 'slide deleted',
    });
  }

  // Handle shared theme deletion if requested.
  if (themeName && deleteTheme) {
    const themeUsage = await countSlidesUsingTheme(gitOrgLogin, repoName, themeName);
    otherSlidesUsingTheme = themeUsage.slides.filter(s => s.id !== slideId).length;

    if (otherSlidesUsingTheme === 0) {
      try {
        await deleteSharedTheme(gitOrgLogin, repoName, themeName);
        themeDeleted = true;
      } catch (error: unknown) {
        console.error('Failed to delete shared theme:', error);
      }
    }
  }

  const classroomId = slide.classroom_id;

  await getPrisma().slide.delete({
    where: { id: slideId },
  });

  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'SLIDES',
    resourceId: slideId,
    action: 'DELETE',
    data: {
      title: auditLabel(slide.title, AUDIT_TITLE_MAX),
      ...(themeName ? { shared_theme: themeName } : {}),
      ...(themeDeleted ? { theme_deleted: true } : {}),
    },
  });

  try {
    await contentManifestService.saveManifest(classroomId);
  } catch (error: unknown) {
    console.error('Failed to update manifest after slide deletion:', error);
  }

  return {
    success: true,
    themeName,
    themeDeleted,
    otherSlidesUsingTheme,
    audit,
  };
}

/**
 * Get slide info including theme usage for the deletion confirmation dialog.
 */
export async function getSlideDeleteInfo(slideId: string) {
  const slide = await loadSlideWithClassroom(slideId);
  if (!slide) {
    throw new Error('Slide not found');
  }

  const gitOrgLogin = slide.classroom?.git_organization?.login;
  if (!gitOrgLogin || !isConnectedGitOrg(slide.classroom.git_organization)) {
    return { slide, themeName: null };
  }

  const repoName = slide.classroom.content_repo;

  // Only a deck can be on a shared theme, so only a deck's delete dialog has a
  // theme question to ask.
  const themeName = isDeckSlide(slide)
    ? await readSharedThemeName({
        orgLogin: gitOrgLogin,
        repo: repoName,
        contentPath: slide.content_path,
      })
    : null;
  if (!themeName) {
    return { slide, themeName: null };
  }

  const themeUsage = await countSlidesUsingTheme(gitOrgLogin, repoName, themeName);
  const otherSlides = themeUsage.slides.filter(s => s.id !== slideId);

  return {
    slide,
    themeName,
    otherSlidesUsingTheme: otherSlides.length,
    slideList: otherSlides,
  };
}

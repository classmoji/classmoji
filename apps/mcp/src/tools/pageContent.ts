/**
 * Page CONTENT tools (content-tools plan Phase 2, §7):
 * page_content_outline / page_content_get / page_content_apply +
 * page_preview_accept / page_preview_discard, plus the asset/cover pair
 * page_asset_upload / page_cover_set (issue #369).
 *
 * Token-efficient granular editing of BlockNote page content stored in the
 * per-classroom content repo (`pages/<slug>/content.json`): outline → get(ids)
 * → apply(ops) — never whole-document round-trips. Every apply is optimistic-
 * locked on the sha the caller last read (`expected_sha`); a mismatch returns
 * the machine-readable CONTENT_CONFLICT code so clients re-read and retry.
 *
 * Preview branches (§3b): applies to a published page default to the page's
 * singleton `preview/<content_path>` branch (drafts commit direct — nobody
 * sees them). Accept = GitHub merge into main + branch delete; a genuine
 * same-block conflict returns a structured per-unit report instead of raw
 * conflict markers. Discard = branch delete, main untouched.
 *
 * The cover image is the one thing here that does NOT go through a preview: it
 * lives beside the blocks in content.json, and page_cover_set writes the live
 * page directly, exactly as the web editor's cover control does — which is what
 * keeps the service's mergeCover assumption ("MCP previews never touch the
 * cover") true.
 *
 * Tier: OWNER_TEACHER — true parity with web page editing (['OWNER','TEACHER']).
 * S1: every tool loads the page WITH its classroom chain and compares
 * classroom_id before touching GitHub (loadPageWithRepoInClassroom).
 */

import { auditResolutions } from '@classmoji/services/audit-label';
import { ClassmojiService, ContentService, validateFile } from '@classmoji/services';
import type { SnapshotResponse } from '@classmoji/collab';
import {
  actorFor,
  checkpointFields,
  fetchSnapshot,
  liveStateFor,
  requireLiveEnv,
  liveSha,
  liveWriteError,
  notifyPreviewChanged,
  parseLiveVersion,
  postCover,
  postMergePreview,
  postOps,
  type CollabEnv,
} from '../collab/client.ts';
import { assertLivePin, expectSinceFor, splitInsertedIds } from '../collab/liveCheck.ts';
import { readLivePage } from '../collab/livePage.ts';
import {
  REPO_REST_MAX_BYTES,
  formatMegabytes,
  repoFileTooLargeMessage,
} from '@classmoji/utils/repo-limits';
import { MCP_BODY_LIMIT_BYTES } from '../bodyLimit.ts';
import { z } from 'zod';
import { readCodeExercise } from '@classmoji/utils/code-exercise';
import { uuidString } from '@classmoji/utils/zod-formats';
import { ToolError } from '../mcp/errors.ts';
import type { ToolContext, ToolDefinition, ToolResult } from '../mcp/registry.ts';
import {
  EXERCISE_HELP,
  exerciseWarnings,
  pageExerciseProblems,
  prepareExerciseOps,
} from './codeExercises.ts';
import { renderAfterPageApply } from './pageRender.ts';
import {
  assertTermMarksAddable,
  assertWritablePageContent,
  termRefusal,
  invalidContentError,
  newContentProblems,
} from './pageContentRules.ts';
import {
  loadPageWithRepoInClassroom,
  mapSemanticMergeError,
  noteServiceAudit,
  ok,
  OWNER_TEACHER,
  serviceActor,
  writeAudit,
  type PageWithRepoRecord,
} from './shared.ts';
import { linksFor, pagesOrigin } from '../links.ts';

// ─── Shared helpers ──────────────────────────────────────────────────────────

/**
 * Git still holds the page as index.html, in a classroom WITHOUT live
 * editing: block ops have nothing to work on, and a replace_all writes
 * content.json.
 */
const LEGACY_GUIDANCE =
  'This page still stores legacy HTML (index.html), so block ops on it are unavailable. ' +
  'One replace_all op with BlockNote blocks writes content.json.';

/**
 * A live classroom's read of a legacy page (it always reaches git: the
 * collab server refuses a legacy page's room and converts nothing). Nothing
 * edits it, live or through a preview, until it is converted.
 */
const LEGACY_LIVE_GUIDANCE =
  'This page is in an old format (legacy HTML, index.html, returned here as it is in git). ' +
  'It cannot be edited live or through a preview until it is converted; the Classmoji team ' +
  'converts such pages.';

/** What a read of a legacy page tells the agent: live classroom or not. */
function legacyReadGuidance(live: boolean): string {
  return live ? LEGACY_LIVE_GUIDANCE : LEGACY_GUIDANCE;
}

/**
 * A preview cut from a legacy page in a live classroom could never be
 * accepted (the accept merges into the live page, and a legacy page has no
 * live page: collab refuses its room).
 */
const LEGACY_LIVE_PREVIEW_REFUSAL =
  'This page is in an old format (legacy HTML), so nothing was changed: a preview of it could ' +
  'never be merged, and it cannot be edited live either until it is converted. The Classmoji ' +
  'team converts such pages.';

/**
 * CONTENT_CONFLICT naming the ref that was compared: when a preview exists,
 * applies stack onto it and the sha must come from a preview read — a stale
 * main sha is the most common mistake, so the message says which re-read fixes it.
 */
function contentConflict(at: 'main' | 'preview' = 'main'): ToolError {
  return new ToolError(
    'invalid_params',
    at === 'preview'
      ? 'Content changed since you read it — a preview exists and applies stack onto it, so ' +
          "re-read with page_content_get at: 'preview' for a fresh sha"
      : 'Content changed since you read it — call page_content_get again for a fresh sha',
    'CONTENT_CONFLICT'
  );
}

// ─── Cover image ─────────────────────────────────────────────────────────────

/** BlockNote's own default: the image centred in its band. */
const DEFAULT_COVER_POSITION = 50;

/**
 * Extensions a cover may have. `validateFile` also allows `.pdf` — and any
 * extension at all where the delivery layer serves the classroom — fine for a
 * generic page asset, not for something rendered as a page's header image.
 */
const COVER_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'];

/** Lowercased file extension of a repo path or URL, query/fragment stripped. */
function extensionOf(ref: string): string | null {
  const path = ref.split(/[?#]/)[0] ?? '';
  return path.toLowerCase().match(/\.[^./]+$/)?.[0] ?? null;
}

/**
 * The cover as the read tools report it: the STORED reference, plus a
 * display_url that can actually be opened.
 *
 * Both, never one: `url` is what lives in content.json and what a later
 * page_cover_set should be handed back, while `display_url` is a signed,
 * expiring address for looking at the image right now. Returning only the
 * stored path would hand an agent a string it cannot fetch; returning only the
 * signed URL would invite it to store one, which is exactly what the save-side
 * canonicalization exists to prevent.
 */
async function coverPayload(
  page: PageWithRepoRecord,
  cover: { url?: unknown; position?: unknown } | null | undefined
): Promise<{ url: string; display_url: string | null; position: number } | null> {
  const url = typeof cover?.url === 'string' ? cover.url : '';
  if (!url) return null;
  return {
    url,
    display_url: await ClassmojiService.pageContent.resolvePageAssetUrl(page, url),
    position: typeof cover?.position === 'number' ? cover.position : DEFAULT_COVER_POSITION,
  };
}

/** A BlockNote block as the tools see it (opaque beyond id/type/children). */
interface BlockNode {
  id?: string;
  type?: string;
  content?: unknown;
  children?: BlockNode[];
  [key: string]: unknown;
}

/** Collect every `text` string reachable through `content` (NOT `children`). */
function collectText(node: unknown, out: string[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectText(item, out);
    return;
  }
  const record = node as Record<string, unknown>;
  if (typeof record.text === 'string') out.push(record.text);
  // Inline containers: styled text/links (content), tables (rows → cells).
  for (const key of ['content', 'rows', 'cells']) {
    if (record[key]) collectText(record[key], out);
  }
}

/** Flattened plain-text preview of a block, truncated to ≤80 chars. */
function blockPreview(block: BlockNode): string {
  const parts: string[] = [];
  collectText(block.content, parts);
  // A code exercise has no content of its own: its title tells it apart.
  if (block.type === 'codeExercise') {
    const props = block.props as { exercise?: unknown } | null | undefined;
    parts.push(readCodeExercise(props?.exercise)?.title ?? '');
  }
  const text = parts.join(' ').replace(/\s+/g, ' ').trim();
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

interface OutlineEntry {
  id: string;
  type: string;
  preview: string;
  depth: number;
  children_count: number;
}

/** Depth-first outline: nested children become entries with depth + 1. */
function flattenOutline(blocks: BlockNode[], depth = 0, out: OutlineEntry[] = []): OutlineEntry[] {
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    out.push({
      id: String(block.id ?? ''),
      type: String(block.type ?? 'unknown'),
      preview: blockPreview(block),
      depth,
      children_count: Array.isArray(block.children) ? block.children.length : 0,
    });
    if (Array.isArray(block.children) && block.children.length > 0) {
      flattenOutline(block.children, depth + 1, out);
    }
  }
  return out;
}

/** Total block count, nested children included. */
function countBlocks(blocks: BlockNode[]): number {
  let count = 0;
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    count += 1;
    if (Array.isArray(block.children)) count += countBlocks(block.children);
  }
  return count;
}

/** Find a block by id anywhere in the tree (incl. nested children). */
function findBlockById(blocks: BlockNode[], id: string): BlockNode | null {
  for (const block of blocks) {
    if (block?.id === id) return block;
    if (Array.isArray(block?.children)) {
      const found = findBlockById(block.children, id);
      if (found) return found;
    }
  }
  return null;
}

/** Humanize the preview's age from its oldest commit date (e.g. '3h', '2d'). */
function humanizeAge(oldestCommitAt: string | undefined): string | undefined {
  if (!oldestCommitAt) return undefined;
  const ms = Date.now() - new Date(oldestCommitAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** Outline/tool payload for the preview state. */
function previewPayload(status: {
  exists: boolean;
  commits_ahead?: number;
  oldest_commit_at?: string;
}) {
  if (!status.exists) return { exists: false };
  const age = humanizeAge(status.oldest_commit_at);
  return {
    exists: true,
    commits_ahead: status.commits_ahead ?? 0,
    ...(age ? { age } : {}),
    ...(status.oldest_commit_at ? { oldest_commit_at: status.oldest_commit_at } : {}),
  };
}

/**
 * Resolve the ref to read for an `at` argument. `at: 'preview'` requires the
 * preview branch to exist; reads then target it (API-path only — the CDN and
 * students always see main).
 */
export async function resolveReadRef(
  page: PageWithRepoRecord,
  at: 'main' | 'preview'
): Promise<string | undefined> {
  if (at !== 'preview') return undefined;
  const status = await ClassmojiService.pageContent.getPreviewStatus(page);
  if (!status.exists) {
    throw new ToolError(
      'invalid_params',
      "No preview branch exists for this page — at: 'preview' requires a pending preview " +
        "(create one with page_content_apply commit: 'preview')"
    );
  }
  return ClassmojiService.pageContent.previewBranchName(page.content_path);
}

// ─── Live editing (classrooms with collab_enabled) ───────────────────────────

// `readLivePage` lives in collab/livePage.ts (the comment tools read the live
// page too, without this module's weight); re-exported for pageRender.ts.
export { readLivePage };

/** The fields every live read reports about the version it read. */
function liveVersionFields(snapshot: SnapshotResponse<'page'>) {
  return {
    sha: liveSha(snapshot.epoch, snapshot.version),
    sha_source: 'live',
    version: snapshot.version,
    epoch: snapshot.epoch,
    live: { open_now: snapshot.live },
    ...checkpointFields(snapshot),
  };
}

// ─── page_content_outline ────────────────────────────────────────────────────

interface PageContentOutlineArgs {
  classroom: string;
  page_id: string;
  at?: 'main' | 'preview';
}

export const pageContentOutlineTool: ToolDefinition<PageContentOutlineArgs> = {
  name: 'page_content_outline',
  title: 'Outline page content',
  description:
    "Returns a compact outline of a page's BlockNote content: one entry per block " +
    '(id, type, ≤80-char text preview, depth, children_count) plus the content sha, the ' +
    'cover image and pending-preview status. Start here, then fetch only the blocks you need with ' +
    'page_content_get (block_ids) and edit them with page_content_apply — never round-trip ' +
    "whole documents. Pass at: 'preview' to outline the pending preview instead of main. In a " +
    "classroom with live editing, main is the live page and sha is its version ('live:E.V')." +
    ' `url` opens the page in the app.',
  scope: 'read',
  roles: OWNER_TEACHER,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    page_id: uuidString().describe('Page id'),
    at: z
      .enum(['main', 'preview'])
      .optional()
      .describe("Read target: 'main' (default) or the pending preview branch"),
  },
  handler: async (args, ctx) => {
    const page = await loadPageWithRepoInClassroom(args.page_id, ctx);
    const status = await ClassmojiService.pageContent.getPreviewStatus(page);
    const at = args.at ?? 'main';
    if (at === 'preview' && !status.exists) {
      throw new ToolError(
        'invalid_params',
        "No preview branch exists for this page — at: 'preview' requires a pending preview " +
          "(create one with page_content_apply commit: 'preview')"
      );
    }
    const ref =
      at === 'preview'
        ? ClassmojiService.pageContent.previewBranchName(page.content_path)
        : undefined;

    // Live editing: 'main' is the live page, read from the collab server.
    const liveState = liveStateFor(page.classroom);
    let fallback: Record<string, unknown> = {};
    if (liveState && at === 'main') {
      const live = await readLivePage(liveState.env, page, ctx.viewer);
      if ('snapshot' in live) {
        const outline = flattenOutline(live.snapshot.content.blocks as BlockNode[]);
        const cover = live.snapshot.content.coverImage;
        return ok({
          page_id: page.id,
          url: linksFor(ctx).page(page.id),
          title: page.title,
          format: 'json',
          ...liveVersionFields(live.snapshot),
          block_count: outline.length,
          has_cover_image: Boolean(cover),
          cover_image: await coverPayload(page, cover),
          preview: previewPayload(status),
          blocks: outline,
          ...pageExerciseProblems(live.snapshot.content.blocks),
        });
      }
      if (live.fallbackNote) fallback = { live_unavailable: true, note: live.fallbackNote };
    }

    const content = await ClassmojiService.pageContent.loadPageContent(page, {
      skipCache: true,
      ...(ref ? { ref } : {}),
    });

    if (content.format !== 'json') {
      return ok({
        page_id: page.id,
        url: linksFor(ctx).page(page.id),
        title: page.title,
        format: content.format === 'html' ? 'html' : 'none',
        sha: content.sha,
        ...(content.format === 'html' ? { sha_source: 'legacy_html' } : {}),
        block_count: 0,
        has_cover_image: false,
        cover_image: null,
        preview: previewPayload(status),
        blocks: [],
        message:
          content.format === 'html'
            ? legacyReadGuidance(liveState !== null && at === 'main')
            : 'This page has no content file yet — create one with a page_content_apply replace_all op.',
        ...fallback,
      });
    }

    const blocks = ClassmojiService.pageContent.ensureBlockIds(
      content.blocks as BlockNode[]
    ) as BlockNode[];
    const outline = flattenOutline(blocks);

    return ok({
      page_id: page.id,
      url: linksFor(ctx).page(page.id),
      title: page.title,
      format: 'json',
      sha: content.sha,
      sha_source: 'content_json',
      block_count: outline.length,
      has_cover_image: Boolean(content.coverImage),
      cover_image: await coverPayload(page, content.coverImage),
      preview: previewPayload(status),
      blocks: outline,
      ...pageExerciseProblems(blocks),
      ...fallback,
    });
  },
};

// ─── page_content_get ────────────────────────────────────────────────────────

interface PageContentGetArgs {
  classroom: string;
  page_id: string;
  block_ids?: string[];
  at?: 'main' | 'preview';
}

export const pageContentGetTool: ToolDefinition<PageContentGetArgs> = {
  name: 'page_content_get',
  title: 'Get page content blocks',
  description:
    'Returns full BlockNote JSON blocks for a page, with stable block ids. Pass block_ids ' +
    '(from page_content_outline) to fetch only specific blocks — preferred on large pages. ' +
    'Omitting block_ids returns the whole document. The returned sha is the expected_sha for ' +
    "a subsequent page_content_apply. Pass at: 'preview' to read the pending preview branch. " +
    "In a classroom with live editing, main is the live page and sha is its version ('live:E.V')." +
    ' `url` opens the page in the app.',
  scope: 'read',
  roles: OWNER_TEACHER,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    page_id: uuidString().describe('Page id'),
    block_ids: z
      .array(z.string().min(1))
      .min(1)
      .max(50)
      .optional()
      .describe(
        'Specific block ids to fetch (≤50, from page_content_outline); omit for the whole document'
      ),
    at: z
      .enum(['main', 'preview'])
      .optional()
      .describe("Read target: 'main' (default) or the pending preview branch"),
  },
  handler: async (args, ctx) => {
    const page = await loadPageWithRepoInClassroom(args.page_id, ctx);
    const ref = await resolveReadRef(page, args.at ?? 'main');

    // Live editing: 'main' is the live page, read from the collab server.
    const liveState = liveStateFor(page.classroom);
    let fallback: Record<string, unknown> = {};
    if (liveState && !ref) {
      const live = await readLivePage(liveState.env, page, ctx.viewer);
      if ('snapshot' in live) {
        return ok(
          selectBlocks(
            {
              page_id: page.id,
              url: linksFor(ctx).page(page.id),
              format: 'json',
              ...liveVersionFields(live.snapshot),
            },
            live.snapshot.content.blocks as BlockNode[],
            await coverPayload(page, live.snapshot.content.coverImage),
            args.block_ids
          )
        );
      }
      if (live.fallbackNote) fallback = { live_unavailable: true, note: live.fallbackNote };
    }

    const content = await ClassmojiService.pageContent.loadPageContent(page, {
      skipCache: true,
      ...(ref ? { ref } : {}),
    });

    if (content.format !== 'json') {
      return ok({
        page_id: page.id,
        url: linksFor(ctx).page(page.id),
        format: content.format === 'html' ? 'html' : 'none',
        sha: content.sha,
        cover_image: null,
        ...(content.format === 'html' ? { sha_source: 'legacy_html', html: content.blocks } : {}),
        message:
          content.format === 'html'
            ? legacyReadGuidance(liveState !== null && !ref)
            : 'This page has no content file yet — create one with a page_content_apply replace_all op.',
        ...fallback,
      });
    }

    const blocks = ClassmojiService.pageContent.ensureBlockIds(
      content.blocks as BlockNode[]
    ) as BlockNode[];

    return ok({
      ...selectBlocks(
        {
          page_id: page.id,
          url: linksFor(ctx).page(page.id),
          format: 'json',
          sha: content.sha,
          sha_source: 'content_json',
        },
        blocks,
        await coverPayload(page, content.coverImage),
        args.block_ids
      ),
      ...fallback,
    });
  },
};

/**
 * page_content_get's payload: the requested blocks (or all of them, with a
 * size warning past 100) after `head` (id, format, version fields).
 */
function selectBlocks(
  head: Record<string, unknown>,
  blocks: BlockNode[],
  cover: Awaited<ReturnType<typeof coverPayload>>,
  blockIds: string[] | undefined
): Record<string, unknown> {
  const totalCount = countBlocks(blocks);
  if (blockIds?.length) {
    const selected: BlockNode[] = [];
    for (const id of blockIds) {
      const block = findBlockById(blocks, id);
      if (!block) {
        throw new ToolError(
          'invalid_params',
          `Unknown block id '${id}' — call page_content_outline for current ids`
        );
      }
      selected.push(block);
    }
    return {
      ...head,
      block_count: totalCount,
      cover_image: cover,
      blocks: selected,
      ...pageExerciseProblems(selected),
    };
  }
  return {
    ...head,
    block_count: totalCount,
    cover_image: cover,
    blocks,
    ...pageExerciseProblems(blocks),
    ...(totalCount >= 100
      ? {
          warning: `This document has ${totalCount} blocks — prefer page_content_outline + block_ids to keep responses small`,
        }
      : {}),
  };
}

// ─── page_content_apply ──────────────────────────────────────────────────────

// Op vocabulary is single-sourced in the service (pageBlockOpSchema) so the
// MCP tool, the pages editor save action, and applyBlockOps validate against
// ONE schema (plan §7 P8). This tool keeps its own tighter .max(25) total-op
// cap below as the override.
const opSchema = ClassmojiService.pageContent.pageBlockOpSchema;

type PageContentOp = z.infer<typeof opSchema>;

interface PageContentApplyArgs {
  classroom: string;
  page_id: string;
  expected_sha?: string;
  ops: PageContentOp[];
  commit?: 'preview' | 'direct';
  mode?: 'live' | 'preview';
  render?: boolean;
}

/** Compact per-op summary for the result payload and the audit row. */
function summarizeOps(ops: PageContentOp[]): Array<Record<string, unknown>> {
  return ops.map(op => {
    switch (op.op) {
      case 'insert':
        return { op: 'insert', count: op.blocks.length };
      case 'replace_all':
        return { op: 'replace_all', count: op.blocks.length };
      default:
        return { op: op.op, id: op.id };
    }
  });
}

type EngineOps = Parameters<typeof ClassmojiService.pageContent.applyBlockOps>[1];

/**
 * The tool error for an op the block engine refused; any other error as it
 * is. `liveRead`: the ops were written from the live page but apply to the
 * last saved version, which can be behind it.
 */
function blockOpRefusal(error: unknown, liveRead = false): unknown {
  if (!(error instanceof Error) || error.name !== 'BlockOpError') return error;
  return new ToolError(
    'invalid_params',
    liveRead && (error as { code?: string }).code === 'UNKNOWN_BLOCK_ID'
      ? `${error.message}. A preview starts from the last saved version, which may not have ` +
          "recently added blocks yet — retry shortly or use mode: 'live'."
      : error.message
  );
}

/**
 * `prepareExerciseOps`, except that an op on a block the page does not have is
 * answered as that: an edit of an exercise that is not there reads as an
 * incomplete new one.
 */
function prepareOps(ops: PageContentOp[], priorBlocks: BlockNode[], liveRead = false) {
  try {
    return prepareExerciseOps(ops, priorBlocks);
  } catch (refusal) {
    try {
      ClassmojiService.pageContent.applyBlockOps(priorBlocks, ops as EngineOps);
    } catch (error) {
      if ((error as { code?: string }).code === 'UNKNOWN_BLOCK_ID') {
        throw blockOpRefusal(error, liveRead);
      }
    }
    throw refusal;
  }
}

/** The note a repaired column layout gets in the apply result. */
const STRUCTURE_REPAIR_NOTE =
  'The ops would have left a column layout BlockNote cannot open, so it was repaired ' +
  '(a columnList needs at least two columns and only columns as children, and a ' +
  'column cannot contain another columnList — a nested one is lifted out to sit ' +
  'after the row). Re-read the outline to see the resulting structure.';

/**
 * Where staff review a page's preview: the pages app renders the preview
 * branch at `?preview=1` (changed blocks highlighted). PAGES_URL is read at
 * call time; outside production it defaults to the local pages app. Null when
 * it cannot be built (production without PAGES_URL, a classroom without a
 * slug), and the result then simply has no link.
 */
function pagePreviewUrl(page: PageWithRepoRecord): string | null {
  const base = pagesOrigin();
  const slug = (page.classroom as { slug?: unknown }).slug;
  if (!base || typeof slug !== 'string' || !slug) return null;
  return `${base}/${encodeURIComponent(slug)}/${encodeURIComponent(page.id)}?preview=1`;
}

/**
 * page_content_apply in live mode: the ops go into the live document through
 * the collab server, as the caller (peers see them as `<name> (agent)`).
 * `expected_sha` is the live version a read returned; the server judges it
 * per block (see liveCheck.ts). The ops are first replayed on the current
 * page here, so a bad id or position is reported plainly before anything is
 * sent.
 */
async function applyLive(
  env: CollabEnv,
  page: PageWithRepoRecord,
  args: PageContentApplyArgs,
  ctx: ToolContext
) {
  assertLivePin('page', args.expected_sha, args.ops);
  let snapshot: SnapshotResponse<'page'>;
  try {
    // The dry run's base, not an agent read: nothing is remembered.
    snapshot = await fetchSnapshot(env, 'page', page.id);
  } catch (error) {
    throw liveWriteError(error, 'page');
  }
  const since = expectSinceFor('page', args.expected_sha, snapshot);

  const priorBlocks = ClassmojiService.pageContent.ensureBlockIds(
    snapshot.content.blocks as BlockNode[]
  ) as BlockNode[];
  const { ops, exercises } = prepareOps(args.ops, priorBlocks);
  args = { ...args, ops };
  // A term mark the live page does not hold that is no term of the page's
  // classroom is refused before anything is sent.
  await assertTermMarksAddable(args.ops, priorBlocks, page.classroom_id);
  const idRemints: Array<{ op_index: number; from: string; to: string }> = [];
  const structureRepairs: Array<{ kind: string; id?: string }> = [];
  let newBlocks: unknown[];
  try {
    newBlocks = ClassmojiService.pageContent.applyBlockOps(priorBlocks, args.ops as EngineOps, {
      onIdRemint: remint => idRemints.push(remint),
      onStructureRepair: repair => structureRepairs.push(repair),
    });
  } catch (error) {
    throw blockOpRefusal(error);
  }
  // Content the page editor cannot open is refused before anything is sent.
  await assertWritablePageContent(
    priorBlocks,
    ClassmojiService.pageContent.ensureBlockIds(newBlocks as BlockNode[])
  );

  // Only what the ops depend on must still be as the agent was shown it:
  // the server judges that inside the live transaction.
  const actor = await actorFor(ctx);
  let response: Awaited<ReturnType<typeof postOps>>;
  try {
    response = await postOps(env, 'page', page.id, args.ops, actor, since);
  } catch (error) {
    throw liveWriteError(error, 'page', { expectedSha: args.expected_sha });
  }
  const { version } = response;
  const epoch = response.epoch ?? snapshot.epoch;
  const insertedIds = splitInsertedIds(args.ops, response.insertedIds);
  const after = ClassmojiService.pageContent.ensureBlockIds(newBlocks) as BlockNode[];

  // Ids come from the live page: the server's insertedIds (re-mints
  // included), not this process's dry run.
  const applied = summarizeOps(args.ops);
  applied.forEach((entry, i) => {
    if (insertedIds && insertedIds[i].length > 0) entry.ids = insertedIds[i];
  });
  if (!insertedIds) {
    for (const remint of idRemints) {
      const entry = applied[remint.op_index];
      if (entry) {
        const reminted =
          (entry.reminted_ids as Array<{ from: string; to: string }> | undefined) ?? [];
        reminted.push({ from: remint.from, to: remint.to });
        entry.reminted_ids = reminted;
      }
    }
  }
  const hasDestructiveOps = args.ops.some(op => op.op === 'replace_all' || op.op === 'delete');

  await writeAudit(ctx, {
    resource_type: 'PAGES',
    resource_id: page.id,
    action: 'UPDATE',
    data: {
      tool: 'page_content_apply',
      ops: applied,
      ...(args.expected_sha ? { expected_sha: args.expected_sha } : {}),
      new_sha: liveSha(epoch, version),
      // Distinct per write: the version this apply produced.
      value: liveSha(epoch, version),
      committed_to: 'live',
      ...(hasDestructiveOps ? { prior_block_count: countBlocks(priorBlocks) } : {}),
      ...(structureRepairs.length > 0 ? { structure_repairs: structureRepairs } : {}),
    },
  });

  return ok({
    success: true,
    url: linksFor(ctx).page(page.id),
    new_sha: liveSha(epoch, version),
    version,
    block_count: countBlocks(after),
    committed_to: 'live',
    applied,
    ...(!insertedIds && Array.isArray(response.insertedIds) && response.insertedIds.length > 0
      ? { inserted_ids: response.insertedIds }
      : {}),
    ...exerciseWarnings(exercises, page.classroom),
    ...(structureRepairs.length > 0
      ? { structure_repairs: structureRepairs, note: STRUCTURE_REPAIR_NOTE }
      : {}),
  });
}

export const pageContentApplyTool: ToolDefinition<PageContentApplyArgs> = {
  name: 'page_content_apply',
  annotations: { destructive: true, openWorld: true },
  title: 'Apply page content edits',
  description:
    'Applies block operations (update / insert / move / delete / replace_all) to a ' +
    "page's BlockNote content. Pass expected_sha from page_content_get or " +
    'page_content_outline, or the new_sha of your last apply; CONTENT_CONFLICT means that sha ' +
    "is stale or unknown: re-read for a fresh one. In live mode it is the version ('live:E.V'), " +
    'required except for pure inserts (their new_sha covers only what they add); edits ' +
    'elsewhere since do not block you, but ops on ' +
    'blocks someone changed since are refused (BLOCK_CHANGED, ids named). ' +
    "mode: 'live' edits the page itself (with live editing on, people in the editor see it " +
    "at once); mode: 'preview' stages the edits, hidden from students, for review as a " +
    "rendered page with the changed blocks highlighted (the result's preview_url), then " +
    'page_preview_accept. Default: ' +
    'live for drafts, preview for published pages. Use preview for big edits: many blocks, ' +
    'restructuring, rewrites. When a preview already exists, preview applies STACK onto it ' +
    "and expected_sha must come from a read at: 'preview' (main's sha will conflict). " +
    'render: true also returns images around the changed blocks (see page_render). ' +
    "Mark a lexicon term with styles: { term: '<id from lexicon_list>' } (UNKNOWN_TERM if " +
    "not this class's). Inline code takes no other formatting and cannot sit inside a link; " +
    'content the page editor cannot open is refused (INVALID_CONTENT, nothing written). Step ' +
    'numbers in page text ("3. Run it") are generated, not part of the heading: never write ' +
    'them into it.',
  scope: 'write',
  roles: OWNER_TEACHER,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    page_id: uuidString().describe('Page id'),
    expected_sha: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Content sha from the last page_content_get/outline read (optimistic lock). Required ' +
          "except for pure inserts in live mode, where it is the version ('live:E.V') and " +
          'protects edits people made since your read to the blocks your ops touch'
      ),
    ops: z
      .array(opSchema)
      .min(1)
      .max(25)
      .describe(
        'Block operations, applied sequentially (later ops see earlier effects). A code ' +
          'exercise, which readers edit and run, is the block ' +
          `{ type: 'codeExercise', props: { exercise } }, exercise being ${EXERCISE_HELP}`
      ),
    mode: z
      .enum(['live', 'preview'])
      .optional()
      .describe(
        "'live' edits the page itself; 'preview' stages the edits for review. Default: live " +
          'for drafts, preview for published pages. Takes precedence over commit'
      ),
    commit: z
      .enum(['preview', 'direct'])
      .optional()
      .describe(
        "Older name for mode: 'preview', or 'direct' (= live). " +
          'Default: preview for published pages, direct for drafts'
      ),
    render: z
      .boolean()
      .optional()
      .describe('Also return images of the page around the changed blocks (default false)'),
  },
  handler: async (args, ctx) => {
    const result = await applyPageEdits(args, ctx);
    return args.render ? renderAfterPageApply(result, args.page_id, ctx) : result;
  },
};

/** page_content_apply itself; `render: true` is layered on by the handler above. */
async function applyPageEdits(args: PageContentApplyArgs, ctx: ToolContext): Promise<ToolResult> {
  const page = await loadPageWithRepoInClassroom(args.page_id, ctx);

  // Live editing: 'live' goes into the live document through the collab
  // server; git main is only its checkpoint and is never written here.
  const liveState = liveStateFor(page.classroom);
  const commit =
    args.mode !== undefined ? (args.mode === 'live' ? 'direct' : 'preview') : args.commit;

  // §3b default routing: published pages preview, drafts direct.
  const committedTo: 'main' | 'preview' =
    (commit ?? (page.is_draft === false ? 'preview' : 'direct')) === 'preview' ? 'preview' : 'main';

  if (liveState && committedTo === 'main') {
    return applyLive(requireLiveEnv(liveState), page, args, ctx);
  }
  if (!args.expected_sha) {
    throw new ToolError(
      'invalid_params',
      'expected_sha is required — pass the sha from page_content_get or page_content_outline'
    );
  }
  // A live read's version stands in for main's sha when a NEW preview is
  // cut from main: the agent read the live page, which has no git sha.
  const liveRead = liveState !== null && parseLiveVersion(args.expected_sha) !== null;

  // Stacking: when a preview already exists and we're committing to it,
  // load FROM it so this apply builds on the pending changes.
  let loadRef: string | undefined;
  if (committedTo === 'preview') {
    const status = await ClassmojiService.pageContent.getPreviewStatus(page);
    if (status.exists) {
      loadRef = ClassmojiService.pageContent.previewBranchName(page.content_path);
    }
  }

  const content = await ClassmojiService.pageContent.loadPageContent(page, {
    skipCache: true,
    ...(loadRef ? { ref: loadRef } : {}),
  });

  // A new preview of a legacy page in a live classroom could never be
  // accepted (the accept merges into the live page, and collab refuses a
  // legacy page's room): nothing edits it until it is converted.
  if (liveState && committedTo === 'preview' && !loadRef && content.format === 'html') {
    throw new ToolError('invalid_params', LEGACY_LIVE_PREVIEW_REFUSAL, 'LIVE_UNSUPPORTED');
  }

  // Legacy HTML (or missing) content: granular ops are meaningless — only a
  // fresh replace_all is allowed (it writes a brand-new content.json).
  // "Missing" is strictly a 404 on both files: an unreadable read rejects out
  // of loadPageContent, so the sha-less create below is reachable only for a
  // page that really has no content file, never for one we could not read.
  if (content.format !== 'json' && args.ops.some(op => op.op !== 'replace_all')) {
    throw new ToolError('invalid_params', LEGACY_GUIDANCE);
  }

  // Which ref the sha was compared against — names the right re-read in
  // CONTENT_CONFLICT messages (stacking reads target the preview branch).
  const conflictAt: 'main' | 'preview' = loadRef ? 'preview' : 'main';

  // Stacking onto a preview needs the preview's own sha, never a live one.
  if (liveRead && loadRef) throw contentConflict('preview');
  const expectedSha = liveRead ? content.sha : args.expected_sha;

  // Optimistic lock (tool-level, works for BOTH sha sources): the sha the
  // caller read must still be the sha of the file we loaded.
  if (content.sha !== null && content.sha !== expectedSha) {
    throw contentConflict(conflictAt);
  }

  const priorBlocks =
    content.format === 'json'
      ? (ClassmojiService.pageContent.ensureBlockIds(content.blocks as BlockNode[]) as BlockNode[])
      : [];
  const priorCount = countBlocks(priorBlocks);

  const { ops: prepared, exercises } = prepareOps(args.ops, priorBlocks, liveRead);
  // Inserted blocks get their (deterministic) ids up front, so the ids the
  // result reports are the ones saved.
  const ops = prepared.map(op =>
    op.op === 'insert'
      ? { ...op, blocks: ClassmojiService.pageContent.ensureBlockIds(op.blocks) }
      : op
  );
  args = { ...args, ops };

  // A term mark the document read above does not hold that is no term of the
  // page's classroom is refused before a preview branch is made; the save
  // service checks the whole document again.
  await assertTermMarksAddable(args.ops, priorBlocks, page.classroom_id);

  // Client-supplied ids that collide with existing ids (or each other) are
  // re-minted deterministically inside applyBlockOps — collected here so the
  // result/audit report the re-mints.
  const idRemints: Array<{ op_index: number; from: string; to: string }> = [];
  const inserted = new Map<number, Array<string | null>>();

  // Ops that would leave the document unopenable (a columnList dropped below
  // two columns, a stray block parked directly in one, a whole row inserted
  // inside a column) are repaired rather
  // than committed as-is. Reported back because the repair changes the
  // layout the caller asked for: silently unwrapping a row would leave an
  // agent believing its delete did exactly what it said.
  const structureRepairs: Array<{ kind: string; id?: string }> = [];

  let newBlocks: unknown[];
  try {
    newBlocks = ClassmojiService.pageContent.applyBlockOps(priorBlocks, args.ops as EngineOps, {
      onIdRemint: remint => {
        // Only ids the caller sent: an inserted block may have got its own above.
        const op = prepared[remint.op_index];
        if (op.op !== 'insert' || findBlockById(op.blocks as BlockNode[], remint.from)) {
          idRemints.push(remint);
        }
      },
      onInsert: ({ op_index, ids }) => inserted.set(op_index, ids),
      onStructureRepair: repair => structureRepairs.push(repair),
    });
  } catch (error) {
    throw blockOpRefusal(error, liveRead);
  }

  // Client-supplied blocks (insert/replace_all payloads) may lack ids —
  // fill them deterministically so this apply PERSISTS stable ids.
  newBlocks = ClassmojiService.pageContent.ensureBlockIds(newBlocks as BlockNode[]);

  // Content the page editor cannot open is refused before anything is
  // written (a preview branch included).
  await assertWritablePageContent(priorBlocks, newBlocks);

  let createdPreviewBranch = false;
  if (committedTo === 'preview') {
    // Create the branch from main's current HEAD when absent (no-op when
    // stacking on an existing preview).
    const ensured = await ClassmojiService.pageContent.ensurePreviewBranch(page);
    createdPreviewBranch = ensured.created;
  }

  // On a create (no content.json read), there is no content.json sha to lock
  // the write on — passing one would 409 every first write (put treats
  // expectedSha + missing file as deleted-since-read). That covers a legacy
  // HTML page too: its sha is index.html's, which the caller's precondition was
  // checked against above, but the write creates content.json beside it.
  // The create is create-only: a content.json that exists at write time (made
  // since the read, or one too corrupt to load) is refused with a 409 —
  // CONTENT_CONFLICT below — never overwritten.
  const isCreate = content.format !== 'json';

  let saved: { sha: string; commit: string };
  try {
    saved = await ClassmojiService.pageContent.savePageContent(page, newBlocks, {
      // Also enforced GitHub-side at write time: catches a racing writer
      // between our read and this commit.
      ...(isCreate ? { createOnly: true } : { expectedSha: expectedSha ?? args.expected_sha }),
      ...(committedTo === 'preview'
        ? { branch: ClassmojiService.pageContent.previewBranchName(page.content_path) }
        : {}),
      message: `page_content_apply: ${page.title}`,
    });
  } catch (error) {
    const status = (error as { status?: number }).status;
    // The save refused a lexicon term mark it adds that is no term of the
    // page's classroom (a 422 too), decided against the version this apply's
    // sha names: a file that moved since answers 409 first. Nothing was
    // written; answered as UNKNOWN_TERM, like the check above.
    const termsRefused = termRefusal(error) !== error;
    // 409 = optimistic-lock loss; 422 on a create = a concurrent creator won
    // the sha-less create race — both mean "re-read for a fresh sha".
    const conflict = status === 409 || (isCreate && status === 422 && !termsRefused);
    if (conflict || termsRefused) {
      // The branch was created by THIS apply and the save failed — delete
      // the fresh (empty) branch so it doesn't strand the page in preview
      // mode with no pending edits. Best-effort.
      if (createdPreviewBranch) {
        try {
          // The branch this failed apply made: nothing the caller asked for.
          await ClassmojiService.pageContent.discardPreview(page, { actor: null });
        } catch (cleanupError: unknown) {
          console.warn(
            '[page_content_apply] Failed to clean up the freshly created preview branch:',
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
          );
        }
      }
      if (conflict) throw contentConflict(conflictAt);
    }
    throw termRefusal(error);
  }

  const applied = summarizeOps(args.ops);
  for (const [i, ids] of inserted) applied[i].ids = ids;
  for (const remint of idRemints) {
    const entry = applied[remint.op_index];
    if (entry) {
      const reminted =
        (entry.reminted_ids as Array<{ from: string; to: string }> | undefined) ?? [];
      reminted.push({ from: remint.from, to: remint.to });
      entry.reminted_ids = reminted;
    }
  }
  const hasDestructiveOps = args.ops.some(op => op.op === 'replace_all' || op.op === 'delete');

  await writeAudit(ctx, {
    resource_type: 'PAGES',
    resource_id: page.id,
    action: 'UPDATE',
    data: {
      tool: 'page_content_apply',
      ops: applied,
      expected_sha: args.expected_sha,
      new_sha: saved.sha,
      // Distinct per write: the version this apply produced.
      value: saved.commit ?? saved.sha,
      commit_sha: saved.commit,
      committed_to: committedTo,
      ...(hasDestructiveOps ? { prior_block_count: priorCount } : {}),
      ...(structureRepairs.length > 0 ? { structure_repairs: structureRepairs } : {}),
    },
  });

  // Open live editors refresh their pending-preview banner.
  if (committedTo === 'preview') await notifyPreviewChanged(page.classroom, 'page', page.id);
  const previewUrl = committedTo === 'preview' ? pagePreviewUrl(page) : null;
  return ok({
    success: true,
    url: linksFor(ctx).page(page.id),
    new_sha: saved.sha,
    block_count: countBlocks(newBlocks as BlockNode[]),
    committed_to: committedTo,
    ...(previewUrl ? { preview_url: previewUrl } : {}),
    applied,
    ...exerciseWarnings(exercises, page.classroom),
    ...(structureRepairs.length > 0
      ? { structure_repairs: structureRepairs, note: STRUCTURE_REPAIR_NOTE }
      : {}),
  });
}

// ─── page_preview_accept ─────────────────────────────────────────────────────

interface PagePreviewArgs {
  classroom: string;
  page_id: string;
}

interface PagePreviewAcceptArgs extends PagePreviewArgs {
  resolutions?: Array<{ id: string; choose: 'ours' | 'theirs' }>;
  expected_ours_sha?: string;
  expected_theirs_sha?: string;
}

/** What a refused accept tells the agent to do. */
const PREVIEW_CONTENT_FIX =
  "Fix the preview with page_content_apply (mode: 'preview', reading it with " +
  "at: 'preview'), or drop it with page_preview_discard.";

/**
 * Refuse (INVALID_CONTENT, nothing merged) a preview whose own edits — the
 * blocks it changed or added since `base`, the page it started from — would
 * leave content the page editor cannot open.
 */
async function assertPreviewContentOpens(base: unknown[], preview: unknown[]): Promise<void> {
  const pageContent = ClassmojiService.pageContent;
  const problems = await newContentProblems(
    pageContent.ensureBlockIds(base),
    pageContent.ensureBlockIds(preview)
  );
  if (problems.length > 0) throw invalidContentError(problems, PREVIEW_CONTENT_FIX);
}

/**
 * The git accept's content check: the preview against the page it started
 * from (its merge-base with main; main itself when that cannot be read).
 */
async function checkGitPreviewContent(page: PageWithRepoRecord): Promise<void> {
  const pageContent = ClassmojiService.pageContent;
  const branch = pageContent.previewBranchName(page.content_path);
  const comparison = await ContentService.compareBranches({
    gitOrganization: page.classroom.git_organization as never,
    repo: page.classroom.content_repo,
    base: 'main',
    head: branch,
  });
  const [theirs, base] = await Promise.all([
    pageContent.loadPageContent(page, { ref: branch, skipCache: true }),
    pageContent.loadPageContent(page, {
      skipCache: true,
      ...(comparison?.merge_base_sha ? { ref: comparison.merge_base_sha } : {}),
    }),
  ]);
  // A preview that is not blocks is the accept's own business.
  if (theirs.format !== 'json') return;
  await assertPreviewContentOpens(
    base.format === 'json' ? (base.blocks as unknown[]) : [],
    theirs.blocks as unknown[]
  );
}

/**
 * page_preview_accept in live mode. The collab server runs the three-way
 * merge (base = the preview's merge-base with main, ours = the live page,
 * theirs = the preview) inside the live transaction and applies it id-aware,
 * so nothing typed meanwhile is reverted; conflicts apply nothing and come
 * back as the usual report. The branch is deleted only once the merge landed.
 */
async function acceptPreviewLive(
  env: CollabEnv,
  page: PageWithRepoRecord,
  args: PagePreviewAcceptArgs,
  ctx: ToolContext
) {
  const pageContent = ClassmojiService.pageContent;
  const branch = pageContent.previewBranchName(page.content_path);
  const comparison = await ContentService.compareBranches({
    gitOrganization: page.classroom.git_organization as never,
    repo: page.classroom.content_repo,
    base: 'main',
    head: branch,
  });
  if (!comparison) {
    throw new ToolError('invalid_params', 'No pending preview for this page — nothing to accept');
  }
  const [theirs, base] = await Promise.all([
    pageContent.loadPageContent(page, { ref: branch, skipCache: true }),
    comparison.merge_base_sha
      ? pageContent.loadPageContent(page, { ref: comparison.merge_base_sha })
      : Promise.resolve(null),
  ]);
  if (theirs.format !== 'json') {
    throw new ToolError(
      'invalid_params',
      'The preview has no page content to merge — discard it with page_preview_discard'
    );
  }
  // Without the page as it was when the preview started there is no telling
  // the preview's edits from what the live page gained since; guessing would
  // delete live work. A page with no content file then merges from empty.
  if (!base || base.format === 'html') {
    throw new ToolError(
      'invalid_params',
      'This preview can no longer be merged into the live page — discard it with ' +
        'page_preview_discard and make the change again'
    );
  }
  if (
    args.resolutions?.length &&
    args.expected_theirs_sha &&
    args.expected_theirs_sha !== theirs.sha
  ) {
    throw new ToolError(
      'invalid_params',
      'The preview changed since that conflict report — call page_preview_accept again ' +
        'without resolutions for a fresh report',
      'CONTENT_CONFLICT'
    );
  }

  // The preview's own edits must open before they reach the live page.
  await assertPreviewContentOpens(
    (base.blocks as unknown[] | null) ?? [],
    theirs.blocks as unknown[]
  );

  const actor = await actorFor(ctx);
  let outcome;
  try {
    outcome = await postMergePreview(env, 'page', page.id, {
      base: {
        blocks: pageContent.ensureBlockIds((base.blocks as unknown[] | null) ?? []),
        coverImage: base.coverImage ?? null,
      },
      theirs: {
        blocks: pageContent.ensureBlockIds(theirs.blocks as unknown[]),
        coverImage: theirs.coverImage ?? null,
      },
      ...(args.resolutions?.length
        ? { resolutions: args.resolutions.map(({ id, choose }) => ({ id, choose })) }
        : {}),
      actor,
    });
  } catch (error) {
    throw liveWriteError(error, 'page', { previewHint: false });
  }

  if (!outcome.applied) {
    // A conflict applied nothing, so it writes no UPDATE row.
    const ids = outcome.conflicts.map(unit => String(unit.id));
    return ok({
      conflict: true,
      units: outcome.conflicts,
      ...(outcome.autoMerged !== undefined ? { auto_merged: outcome.autoMerged } : {}),
      ours_sha: 'live',
      theirs_sha: theirs.sha,
      message:
        `${ids.length} conflict(s) between the live page (ours) and the preview (theirs) need a ` +
        'decision; nothing was applied. Call page_preview_accept again with resolutions (one ' +
        "{id, choose: 'ours'|'theirs'} per conflict id — '__order__' addresses a block-order " +
        "conflict), passing this report's theirs_sha as expected_theirs_sha; the live side is " +
        're-merged at that moment. Or page_preview_discard to drop the preview.',
    });
  }

  // Delete the branch only if it is still exactly what was merged: a commit
  // that landed on it during the accept would otherwise be lost unseen.
  let previewKept: string | null = null;
  try {
    const nowAt = await ContentService.compareBranches({
      gitOrganization: page.classroom.git_organization as never,
      repo: page.classroom.content_repo,
      base: 'main',
      head: branch,
    });
    if (nowAt && nowAt.head_sha !== comparison.head_sha) {
      previewKept =
        'The preview is merged into the live page, but new edits landed on it during the ' +
        'accept, so it was kept with them — review it and accept again, or discard it.';
    } else if (nowAt) {
      // The accept's own row (below) records it.
      await pageContent.discardPreview(page, { actor: null });
    }
  } catch (error) {
    console.warn('[page_preview_accept] Merged live but could not delete the preview:', error);
    previewKept =
      'The preview is merged into the live page, but its branch could not be deleted — ' +
      'call page_preview_discard to remove it.';
  }
  await notifyPreviewChanged(page.classroom, 'page', page.id);

  await writeAudit(ctx, {
    resource_type: 'PAGES',
    resource_id: page.id,
    action: 'UPDATE',
    data: {
      tool: 'page_preview_accept',
      outcome: 'merged',
      committed_to: 'live',
      semantic: true,
      new_version: outcome.version,
      ...(args.resolutions?.length ? auditResolutions(args.resolutions) : {}),
      ...(previewKept ? { preview_kept: true } : {}),
    },
  });
  return ok({
    success: true,
    merged: true,
    committed_to: 'live',
    version: outcome.version,
    ...(args.resolutions?.length ? { resolved: args.resolutions } : {}),
    ...(previewKept ? { preview_kept: true, message: previewKept } : {}),
  });
}

export const pagePreviewAcceptTool: ToolDefinition<PagePreviewAcceptArgs> = {
  name: 'page_preview_accept',
  annotations: { destructive: false, openWorld: true },
  title: 'Accept a page preview',
  description:
    "Publishes a page's pending preview: merges the preview branch into main and deletes the " +
    'branch. Non-overlapping edits merge automatically (git first, then a per-block semantic ' +
    '3-way merge — the result reports semantic: true with the auto_merged count when that ' +
    'layer kicked in). Only genuine same-block collisions stop the accept: you get a report of ' +
    'just those blocks (ours = main, theirs = preview, base) plus auto_merged. A block-order ' +
    "conflict appears as a units entry with id '__order__' (unlike deck_preview_accept, which " +
    'reports top-level order separately as order_conflict). To finish, ' +
    'either call this tool again with resolutions — one {id, choose: ours|theirs} per reported ' +
    "conflict id (ours = keep the live main version, theirs = keep the preview's), passing the " +
    "report's ours_sha/theirs_sha as expected_ours_sha/expected_theirs_sha to pin your choices " +
    'to the state you reviewed — or re-read ' +
    'fresh main with page_content_get, re-apply merged blocks with page_content_apply and ' +
    'accept again, or page_preview_discard. With live editing on, the preview merges into the ' +
    'live page (ours = live) and a conflict applies nothing. A preview whose edits the page ' +
    'editor cannot open is refused (INVALID_CONTENT, nothing merged).',
  scope: 'write',
  roles: OWNER_TEACHER,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    page_id: uuidString().describe('Page id'),
    resolutions: z
      .array(
        z
          .object({
            id: z.string().min(1),
            choose: z.enum(['ours', 'theirs']),
          })
          .strict()
      )
      .min(1)
      .max(100)
      .optional()
      .describe(
        "Per-conflict choices from a prior conflict report: ours = keep main's (live) version, " +
          "theirs = keep the preview's. Must cover EVERY reported conflict id — block ids plus " +
          "the '__order__' sentinel when a block-order conflict was reported. Omit to attempt " +
          'a plain accept.'
      ),
    expected_ours_sha: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Pass the ours_sha from the conflict report your resolutions answer. If main's " +
          'content changed since that report, the accept fails with CONTENT_CONFLICT instead ' +
          'of applying reviewed choices to unseen content. Only meaningful with resolutions. ' +
          "With live editing on it is not checked (the report says 'live'): the live page " +
          'is re-merged atomically when the accept runs.'
      ),
    expected_theirs_sha: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Pass the theirs_sha from the conflict report your resolutions answer (same staleness ' +
          'pin for the preview side). Only meaningful with resolutions.'
      ),
  },
  handler: async (args, ctx) => {
    const page = await loadPageWithRepoInClassroom(args.page_id, ctx);

    const status = await ClassmojiService.pageContent.getPreviewStatus(page);
    if (!status.exists) {
      throw new ToolError('invalid_params', 'No pending preview for this page — nothing to accept');
    }

    // Live editing: the preview merges into the live document, not main.
    const liveState = liveStateFor(page.classroom);
    if (liveState) return acceptPreviewLive(requireLiveEnv(liveState), page, args, ctx);

    // Content the page editor cannot open is never merged into main.
    await checkGitPreviewContent(page);

    // ── Resolutions path: apply chooser decisions to the conflicted merge ──
    if (args.resolutions?.length) {
      let result;
      try {
        // The service records the resolved merge for this caller.
        result = await ClassmojiService.pageContent.resolvePreviewConflicts(page, {
          resolutions: args.resolutions,
          ...(args.expected_ours_sha ? { expectedOursSha: args.expected_ours_sha } : {}),
          ...(args.expected_theirs_sha ? { expectedTheirsSha: args.expected_theirs_sha } : {}),
          actor: serviceActor(ctx, 'page_preview_accept'),
        });
      } catch (error: unknown) {
        throw mapSemanticMergeError(error, 'page_preview_accept');
      }
      noteServiceAudit(ctx, result.audit);
      await notifyPreviewChanged(page.classroom, 'page', page.id);

      return ok({
        success: true,
        merged: true,
        semantic: true,
        resolved: args.resolutions,
        auto_merged: result.auto_merged,
        new_sha: result.sha,
        ...(result.preview_kept ? { preview_kept: true, reason: result.reason } : {}),
      });
    }

    let result;
    try {
      // The service records a merge for this caller; a conflict merged
      // nothing and writes no row.
      result = await ClassmojiService.pageContent.acceptPreview(page, {
        actor: serviceActor(ctx, 'page_preview_accept'),
      });
    } catch (error: unknown) {
      throw mapSemanticMergeError(error, 'page_preview_accept');
    }
    noteServiceAudit(ctx, result.audit);

    if (result.merged) {
      await notifyPreviewChanged(page.classroom, 'page', page.id);

      return ok({
        success: true,
        merged: true,
        new_sha: result.sha,
        ...(result.semantic ? { semantic: true, auto_merged: result.auto_merged } : {}),
        ...(result.preview_kept
          ? {
              preview_kept: true,
              message:
                'New changes arrived during accept — the preview branch was retained with the ' +
                `newer edits (${result.reason ?? 'concurrent apply'}). Review and accept again, ` +
                'or discard.',
            }
          : {}),
      });
    }

    // A conflict merged nothing, so it writes no UPDATE row.
    return ok({
      conflict: true,
      units: result.units,
      auto_merged: result.auto_merged,
      ours_sha: result.ours_sha,
      theirs_sha: result.theirs_sha,
      message:
        `${result.auto_merged} change(s) auto-merge cleanly; ${result.units.length} conflict(s) ` +
        'need a decision. Resolve by calling page_preview_accept again with resolutions ' +
        "(one {id, choose: 'ours'|'theirs'} per conflict id — '__order__' addresses a " +
        "block-order conflict; ours = main, theirs = preview), passing this report's " +
        'ours_sha/theirs_sha as expected_ours_sha/expected_theirs_sha — or re-read fresh main with ' +
        'page_content_get, re-apply merged blocks with page_content_apply and accept again, ' +
        'or page_preview_discard to drop the preview.',
    });
  },
};

// ─── page_preview_discard ────────────────────────────────────────────────────

export const pagePreviewDiscardTool: ToolDefinition<PagePreviewArgs> = {
  name: 'page_preview_discard',
  annotations: { destructive: true, openWorld: true },
  title: 'Discard a page preview',
  description:
    "Deletes a page's pending preview branch, permanently dropping its uncommitted edits. " +
    'Main is untouched. Safe to call when no preview exists (reports it was already gone).',
  scope: 'write',
  roles: OWNER_TEACHER,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    page_id: uuidString().describe('Page id'),
  },
  handler: async (args, ctx) => {
    const page = await loadPageWithRepoInClassroom(args.page_id, ctx);

    // The service records the deleted branch for this caller; a preview that
    // was already gone deleted nothing and writes no DELETE row.
    const result = await ClassmojiService.pageContent.discardPreview(page, {
      actor: serviceActor(ctx, 'page_preview_discard'),
    });
    noteServiceAudit(ctx, result.audit);
    await notifyPreviewChanged(page.classroom, 'page', page.id);

    return ok({
      success: true,
      discarded: true,
      ...(result.existed ? {} : { note: 'Preview branch was already gone' }),
    });
  },
};

// ─── page_asset_upload ───────────────────────────────────────────────────────

/**
 * What this tool can carry, derived from the request body it arrives in.
 *
 * The file rides in the JSON-RPC body as base64, so the tool can take only what
 * fits in `MCP_BODY_LIMIT_BYTES` (8 MiB) — well under the repository's own
 * per-file ceiling (`REPO_REST_MAX_BYTES`, 35 MB), which the page editor's
 * upload reaches. The cap is the smaller of the two, so it follows the
 * repository's number if that ever drops below what the body can carry.
 *
 * `ENVELOPE_RESERVE_BYTES` is the room kept for everything in the body that is
 * not the file: the JSON-RPC envelope, the other arguments, a `data:` prefix.
 */
const ENVELOPE_RESERVE_BYTES = 64 * 1024;

/**
 * The cap on the `content_base64` STRING: the body less the envelope. A string
 * cannot be longer in characters than it is in JSON bytes, so anything past
 * this could not have arrived in a legal body — it turns an absurd payload into
 * an invalid_params the agent can read, instead of a bare HTTP 413.
 */
export const MAX_CONTENT_BASE64_CHARS = MCP_BODY_LIMIT_BYTES - ENVELOPE_RESERVE_BYTES;

/**
 * The largest DECODED file whose base64 still fits the body when an encoder
 * wraps it at 76 columns with CRLF — which JSON escapes to four bytes per line
 * break, so 80 body bytes for every 76 of payload. The generous case, so a
 * legal file is never refused for how it was encoded.
 */
const BODY_FIT_MAX_BYTES = Math.floor((MAX_CONTENT_BASE64_CHARS * (76 / 80)) / 4) * 3;

/** The most one page_asset_upload may carry, decoded — about 5.6 MB. */
export const PAGE_ASSET_MAX_BYTES = Math.min(REPO_REST_MAX_BYTES, BODY_FIT_MAX_BYTES);
const PAGE_ASSET_MAX_LABEL = formatMegabytes(PAGE_ASSET_MAX_BYTES);

/**
 * Whitespace and an optional `data:<mime>;base64,` wrapper are transport, not
 * payload. Encoders wrap at 76 columns and agents paste whole data URLs; both
 * are the caller being ordinary, and neither changes a byte of the file.
 */
function unwrapBase64(value: string): string {
  return value.replace(/\s+/g, '').replace(/^data:[^;,]*;base64,/i, '');
}

/** Decode base64 strictly: Buffer.from ignores garbage, which would commit junk. */
function decodeBase64(value: string): Buffer {
  const base64 = unwrapBase64(value);
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    throw new ToolError(
      'invalid_params',
      'content_base64 is not valid base64 — send the standard alphabet, padded to a multiple ' +
        'of 4 with "=" (line breaks and a whole data: URL wrapper are fine)'
    );
  }
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length === 0) {
    throw new ToolError('invalid_params', 'content_base64 decoded to zero bytes');
  }
  return buffer;
}

interface PageAssetUploadArgs {
  classroom: string;
  page_id: string;
  filename: string;
  content_base64: string;
}

export const pageAssetUploadTool: ToolDefinition<PageAssetUploadArgs> = {
  name: 'page_asset_upload',
  annotations: { destructive: false, openWorld: true },
  // Uploads commit binary to the content repo — bursts of five, then one every
  // twenty seconds, rather than the default twenty.
  rateLimit: { capacity: 5, refillPerSecond: 0.05 },
  title: 'Upload a page asset',
  description:
    `Commits a file (≤${PAGE_ASSET_MAX_LABEL} decoded) into the page's assets folder in the ` +
    'classroom content repo and returns the reference to use for it. Store the returned `url` ' +
    '— pass it to page_cover_set, or put it in a block via page_content_apply. `display_url` ' +
    'is a signed, expiring address for VIEWING the file; never store that one. File types: any ' +
    'extension in a classroom whose content Classmoji serves; elsewhere only .png .jpg .jpeg ' +
    '.gif .webp .svg .pdf — a refusal names the allowed list. Page covers must be images. ' +
    'Larger files, and Pro videos: file_upload_start (no base64) or file_import_url.',
  scope: 'write',
  roles: OWNER_TEACHER,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    page_id: uuidString().describe('Page id'),
    filename: z
      .string()
      .min(1)
      .max(200)
      .describe(
        'Original filename WITH its extension — it decides the file type and is sanitized ' +
          'and timestamp-prefixed before it is stored'
      ),
    content_base64: z
      .string()
      .min(1)
      .max(MAX_CONTENT_BASE64_CHARS)
      .describe(
        `The file bytes, base64-encoded and "="-padded (≤${PAGE_ASSET_MAX_LABEL} decoded). ` +
          'Line breaks and a whole data: URL wrapper are both accepted.'
      ),
  },
  handler: async (args, ctx) => {
    const page = await loadPageWithRepoInClassroom(args.page_id, ctx);
    const buffer = decodeBase64(args.content_base64);

    // This tool's own ceiling — what fits in the request body — before the
    // repository's, which is higher.
    if (buffer.length > PAGE_ASSET_MAX_BYTES) {
      throw new ToolError(
        'invalid_params',
        `The file is ${formatMegabytes(buffer.length)} decoded; page_asset_upload takes up to ` +
          `${PAGE_ASSET_MAX_LABEL}. ` +
          (buffer.length > REPO_REST_MAX_BYTES
            ? `${repoFileTooLargeMessage()} On Pro, file_upload_start stores it in media.`
            : 'Upload a file this size with file_upload_start instead.')
      );
    }

    // The same check ContentService.upload runs, with the same classroom type
    // policy, run BEFORE it: uploadPageAsset asks GitHub for the content repo's
    // default branch first, so leaving this to the service would spend a round
    // trip to learn the extension is wrong.
    const validation = validateFile({
      filename: args.filename,
      size: buffer.length,
      fileTypes: ClassmojiService.contentDelivery.uploadFileTypes(page.classroom),
    });
    if (!validation.valid) {
      // An agent tends to send the path it read the file from; say what to send.
      const hint = /[/\\]/.test(args.filename) ? ' Send just the file name, without folders.' : '';
      throw new ToolError('invalid_params', (validation.error ?? 'Invalid file') + hint);
    }

    let uploaded: Awaited<ReturnType<typeof ClassmojiService.pageContent.uploadPageAsset>>;
    try {
      // The service records the committed file for this caller.
      uploaded = await ClassmojiService.pageContent.uploadPageAsset(page, buffer, args.filename, {
        actor: serviceActor(ctx, 'page_asset_upload'),
      });
    } catch (error) {
      // The storage router sends this file to media (a Pro video, or a file
      // over the repository's cap): not a commit this tool can make. Say which
      // tool can, rather than a bare refusal the agent cannot act on.
      if (ClassmojiService.media.isMediaRoutingError(error)) {
        throw new ToolError(
          'invalid_params',
          `${error.message} Upload it with file_upload_start instead.`,
          'USE_MEDIA'
        );
      }
      throw error;
    }

    noteServiceAudit(ctx, uploaded.audit);

    return ok({
      success: true,
      path: uploaded.path,
      url: uploaded.url,
      display_url: uploaded.displayUrl,
      sha: uploaded.sha,
      size: buffer.length,
    });
  },
};

// ─── page_cover_set ──────────────────────────────────────────────────────────

/**
 * Both "this page cannot hold a cover yet" cases point at the same in-band fix,
 * because an agent that is told only to "open the web editor" is told to stop.
 * A `replace_all` op through page_content_apply writes a fresh content.json,
 * which is what a cover lives in.
 */
const COVER_NO_CONTENT_GUIDANCE =
  'This page has no content.json yet, so there is nowhere to record a cover image. Add blocks ' +
  'first with a page_content_apply replace_all op, then set the cover.';

const COVER_LEGACY_GUIDANCE =
  'This page is still legacy HTML (index.html), which has nowhere to record a cover image. ' +
  'Opening it in the web editor does not convert it: the Classmoji team converts such pages. ' +
  'To set a cover now, write its content as BlockNote blocks with a page_content_apply ' +
  'replace_all op (that creates content.json and replaces the old content), then set the cover.';

/**
 * CONTENT_CONFLICT for a tool that takes no sha. page_content_apply's version
 * tells the caller to re-read for a fresh one; that advice is nonsense here,
 * where the lock is read inside the call, and following it would send an agent
 * hunting for an argument that does not exist.
 */
function coverConflict(): ToolError {
  return new ToolError(
    'invalid_params',
    'The page content changed underneath this cover write, so nothing was committed — ' +
      'call page_cover_set again',
    'CONTENT_CONFLICT'
  );
}

interface PageCoverSetArgs {
  classroom: string;
  page_id: string;
  url?: string | null;
  position?: number;
}

/**
 * What a cover call asks for, against the page's current cover: either a
 * result to return as is (nothing to change) or the cover to write. Shared by
 * the git write and the live one.
 */
async function planCover(
  page: PageWithRepoRecord,
  current: { url?: string; position?: number; style?: 'glass' | 'inset' } | null | undefined,
  args: PageCoverSetArgs
): Promise<
  | { kind: 'unchanged'; result: ReturnType<typeof ok> }
  | {
      kind: 'write';
      nextCover: { url: string; position: number; style?: 'glass' | 'inset' } | null;
    }
> {
  // Removing a cover that isn't there changed nothing, and committing an
  // identical content.json to say so would still bump the sha under every
  // reader holding one. Idempotent, and free.
  if (args.url === null && !current) {
    return {
      kind: 'unchanged' as const,
      result: ok({
        success: true,
        cover_image: null,
        unchanged: true,
        note: 'This page had no cover image — nothing to remove',
      }),
    };
  }
  if (args.url === undefined && !current) {
    throw new ToolError(
      'invalid_params',
      'This page has no cover image to reposition — pass url to set one'
    );
  }

  // Omitted position keeps what the page has, so swapping the image alone
  // does not silently re-centre a cover somebody had positioned. A stored
  // cover with no position reads as 50, which is what a content read reports
  // for it too.
  const currentPosition = current?.position ?? DEFAULT_COVER_POSITION;
  const nextPosition = args.position ?? currentPosition;

  // What a caller hands back is whatever it was last shown, and what it was
  // shown is a signed display_url. Canonicalizing here (rather than leaving
  // it to the save) is what makes the ownership check below meaningful and
  // the no-op comparison honest — both need the STORED form, not the input.
  let nextUrl = current?.url ?? '';
  if (typeof args.url === 'string') {
    const canonical = await ClassmojiService.pageContent.canonicalizePageCoverRef(page, args.url);
    if (canonical === null) {
      throw new ToolError(
        'invalid_params',
        `A cover must be an image in this classroom's content repo — upload one with ` +
          `page_asset_upload, or pass a media://… image ref from media_list. '${args.url}' ` +
          'does not name one.'
      );
    }
    nextUrl = canonical;
  }

  // This tool has no way to set a style — a cover's presentation (full-bleed
  // behind the windowed host, or the traditional inset) is an instructor's
  // choice made in the editor — so whatever the page already had is kept.
  const nextCover =
    args.url === null
      ? null
      : {
          url: nextUrl,
          position: nextPosition,
          ...(current?.style ? { style: current.style } : {}),
        };

  // Asking for the cover the page already has is a legitimate call — a retry,
  // or an agent re-asserting state it cannot see. Committing it would bump
  // content.json's sha and stamp the page for no change at all.
  if (nextCover && current && current.url === nextCover.url && currentPosition === nextPosition) {
    return {
      kind: 'unchanged' as const,
      result: ok({
        success: true,
        cover_image: await coverPayload(page, current),
        unchanged: true,
        note: 'This page already had exactly this cover image and position',
      }),
    };
  }

  return { kind: 'write' as const, nextCover };
}

/** page_cover_set in live mode: the cover goes into the live document. */
async function setCoverLive(
  env: CollabEnv,
  page: PageWithRepoRecord,
  args: PageCoverSetArgs,
  ctx: ToolContext
) {
  let snapshot: SnapshotResponse<'page'>;
  try {
    snapshot = await fetchSnapshot(env, 'page', page.id);
  } catch (error) {
    throw liveWriteError(error, 'page', { previewHint: false });
  }
  const current = snapshot.content.coverImage;
  const planned = await planCover(page, current, args);
  if (planned.kind === 'unchanged') return planned.result;
  const { nextCover } = planned;

  const actor = await actorFor(ctx);
  let version: number;
  let epoch = snapshot.epoch;
  try {
    const answer = await postCover(env, page.id, nextCover, actor);
    version = answer.version;
    if (typeof answer.epoch === 'number') epoch = answer.epoch;
  } catch (error) {
    throw liveWriteError(error, 'page', { previewHint: false });
  }
  // A cover set shows the agent no block: new_sha vouches for nothing, so an
  // op pinned to it is refused (unknown-pin) until the agent re-reads.

  await writeAudit(ctx, {
    resource_type: 'PAGES',
    resource_id: page.id,
    action: 'UPDATE',
    data: {
      tool: 'page_cover_set',
      ...(nextCover ? { url: nextCover.url, position: nextCover.position } : { removed: true }),
      ...(current ? { prior_url: current.url, prior_position: current.position } : {}),
      new_sha: liveSha(epoch, version),
      // Distinct per write: the version this cover set produced.
      value: liveSha(epoch, version),
      committed_to: 'live',
    },
  });

  await ClassmojiService.page.quickUpdate(page.id, { updated_at: new Date() });

  return ok({
    success: true,
    cover_image: await coverPayload(page, nextCover),
    new_sha: liveSha(epoch, version),
    version,
  });
}

export const pageCoverSetTool: ToolDefinition<PageCoverSetArgs> = {
  name: 'page_cover_set',
  annotations: { destructive: false, idempotent: true, openWorld: true },
  title: "Set a page's cover image",
  description:
    "Sets, repositions, or removes a page's cover (header) image. The cover must be an image in " +
    "this classroom's own content repo — upload one with page_asset_upload (or file_upload_start) " +
    'and pass the `url`/ref it returns, or reuse the cover_image.url a content read gave you — or ' +
    'a media://… image ref from media_list. External image URLs are refused. Pass url: null to ' +
    'remove the cover; omit url and pass position alone to reposition ' +
    'the current image. position is the vertical focal point, 0 (top) to 100 (bottom), default ' +
    '50. Unlike page_content_apply this always writes the LIVE page — never a preview branch — ' +
    'exactly as the web editor does, so students see it immediately.',
  scope: 'write',
  roles: OWNER_TEACHER,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    page_id: uuidString().describe('Page id'),
    url: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .describe(
        "Reference to an image in this classroom's content repo (from page_asset_upload, or " +
          'the cover_image.url a content read returned), or a media://… image ref. null removes ' +
          'the cover; omit it to keep the current image and change only position. A repo ' +
          'reference must end in .png .jpg .jpeg .gif .webp or .svg'
      ),
    position: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe(
        'Vertical focal point, 0 (top) to 100 (bottom). Omitted: keeps the current position, ' +
          'or 50 for a page that had no cover'
      ),
  },
  handler: async (args, ctx) => {
    const page = await loadPageWithRepoInClassroom(args.page_id, ctx);

    // Neither argument means no expressible intent — "set the cover to what it
    // already is" is not one, and guessing at removal would be destructive.
    if (args.url === undefined && args.position === undefined) {
      throw new ToolError(
        'invalid_params',
        'Pass url to set or remove the cover, position to reposition it, or both'
      );
    }
    // A `media://` reference has no extension to read — it names a row, and
    // whether that row is an IMAGE of this classroom is the canonicalization's
    // question below. A signed media URL does carry one (its `orig.{ext}`
    // variant), so it is held to the image list here like any other URL.
    if (typeof args.url === 'string' && !args.url.startsWith('media://')) {
      const ext = extensionOf(args.url);
      if (!ext || !COVER_IMAGE_EXTENSIONS.includes(ext)) {
        throw new ToolError(
          'invalid_params',
          `A cover must be an image — ${COVER_IMAGE_EXTENSIONS.join(', ')}, not '${args.url}'`
        );
      }
    }

    // Live editing: the cover lives in the live document's meta, written
    // through the collab server; git is never touched here.
    const liveState = liveStateFor(page.classroom);
    if (liveState) return setCoverLive(requireLiveEnv(liveState), page, args, ctx);

    const content = await ClassmojiService.pageContent.loadPageContent(page, { skipCache: true });

    // Nothing converts a legacy page on the way past (the web's cover save
    // refuses one too), and writing content.json without its blocks would
    // silently drop the page's HTML.
    if (content.format === 'html') {
      throw new ToolError('invalid_params', COVER_LEGACY_GUIDANCE);
    }
    // 'none' means the page has no content file — an unreadable read rejects
    // before it gets here. This tool writes the blocks back, so it refuses that
    // case too: a page with nothing to read from has no sha to lock on, and
    // would be given one blank paragraph and a CAS-less write. A cover write
    // never creates the file it edits.
    if (content.format !== 'json' || !content.sha) {
      throw new ToolError('invalid_params', COVER_NO_CONTENT_GUIDANCE);
    }

    const current = content.coverImage;
    const planned = await planCover(page, current, args);
    if (planned.kind === 'unchanged') return planned.result;
    const { nextCover } = planned;

    let saved: {
      sha: string;
      commit: string;
      coverImage: { url: string; position: number } | null;
    };
    try {
      saved = await ClassmojiService.pageContent.savePageContent(page, content.blocks, {
        coverImage: nextCover,
        // Cover-only write: the blocks go back exactly as they were read, under
        // the sha they were read at.
        expectedSha: content.sha,
        message: `page_cover_set: ${page.title}`,
      });
    } catch (error) {
      if ((error as { status?: number }).status === 409) throw coverConflict();
      throw error;
    }

    // Audit BEFORE the stamp: the commit has already landed, and the row that
    // records who made it must not be lost to a failure in the cosmetic step
    // that follows.
    await writeAudit(ctx, {
      resource_type: 'PAGES',
      resource_id: page.id,
      action: 'UPDATE',
      data: {
        tool: 'page_cover_set',
        ...(saved.coverImage
          ? { url: saved.coverImage.url, position: saved.coverImage.position }
          : { removed: true }),
        ...(current ? { prior_url: current.url, prior_position: current.position } : {}),
        new_sha: saved.sha,
        // Distinct per write: the version this cover set produced.
        value: saved.commit ?? saved.sha,
        commit_sha: saved.commit,
      },
    });

    // The page row itself is untouched by a content commit, so the list views
    // that sort and stamp by updated_at would never notice. Same stamp the web
    // route makes after its own cover write.
    await ClassmojiService.page.quickUpdate(page.id, { updated_at: new Date() });

    // The cover AS STORED, not as asked for — they differ whenever the caller
    // passed a signed URL back.
    return ok({
      success: true,
      cover_image: await coverPayload(page, saved.coverImage),
      new_sha: saved.sha,
    });
  },
};

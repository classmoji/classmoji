/**
 * Page tools — page_create / page_update / page_delete.
 *
 * Tier confirmed against apps/webapp/app/routes/admin.$class.pages.$pageId/action.ts
 * and admin.$class.pages.new/route.tsx: every intent is gated
 * ['OWNER','TEACHER'] (ASSISTANT excluded).
 *
 * Backbone (plan §5.2 gap 2, extract-first — Phase 3): page.createPage is the
 * choreography extracted from admin.$class.pages.new + api.pages.batch
 * (content-repo ensure → content.json upload → DB row → manifest refresh); both
 * webapp paths and this tool now share it. page.quickUpdateRecorded
 * (metadata-only DB update that answers the fields it changed; fires
 * PAGE_PUBLISHED/PAGE_UNPUBLISHED notifications on an is_draft flip) and page.deletePage (orchestrated: removes the page's folder from the
 * shared per-classroom content repo via ContentService.deleteFolder —
 * tolerating GitHub failure — then deletes the DB row and refreshes the
 * content manifest) were already orchestrated.
 *
 * S1: the web update/delete action trusts the URL pageId without re-verifying
 * the page's classroom; MCP does NOT mirror that hole — the page is loaded and
 * its classroom_id compared to the authorized classroom before mutating.
 * page_create writes only into the authorized classroom by construction
 * (classroomId comes from the resolved ClassroomContext).
 */

import { ClassmojiService } from '@classmoji/services';
import { z } from 'zod';
import { uuidString } from '@classmoji/utils/zod-formats';
import { closeLiveDocBeforeDelete, notifyLiveMetaChanged } from '../collab/lifecycle.ts';
import { ToolError } from '../mcp/errors.ts';
import type { ToolDefinition } from '../mcp/registry.ts';
import { writableConvertedBlocks } from './pageContentRules.ts';
import {
  loadPageInClassroom,
  ok,
  OWNER_TEACHER,
  requireClassroomCtx,
  writeAudit,
} from './shared.ts';

/** Prisma unique-violation (P2002) — Page is @@unique([classroom_id, title]). */
function isUniqueTitleViolation(error: unknown): boolean {
  return hasErrorCode(error, 'P2002');
}

/** page.createPage's refuse-before-GitHub-write collision (U3): the new
 * title normalizes to a content path an existing page already occupies. */
function isContentPathConflict(error: unknown): boolean {
  return hasErrorCode(error, 'PAGE_CONTENT_PATH_CONFLICT');
}

function hasErrorCode(error: unknown, code: string): boolean {
  let current: unknown = error;
  while (current instanceof Error) {
    if ('code' in current && (current as { code?: string }).code === code) return true;
    current = current.cause;
  }
  return false;
}

/**
 * How long page_create waits for its `html` conversion: inside the request's
 * 60 s timeout (`MCP_REQUEST_TIMEOUT_MS`), with room left for the commit.
 */
const PAGE_HTML_CONVERT_WAIT_MS = 30_000;

interface PageCreateArgs {
  classroom: string;
  title: string;
  html?: string;
}

export const pageCreateTool: ToolDefinition<PageCreateArgs> = {
  name: 'page_create',
  annotations: { destructive: false, openWorld: true },
  title: 'Create a page',
  description:
    "Creates a new course page in the classroom's shared content repo on Github or Gitlab (a " +
    'block-based content.json), the database record (created as a draft), and a content-manifest ' +
    'refresh. Edit its content with page_content_apply (start from page_content_outline); ' +
    'publish it with page_update (is_draft: false). The optional html param seeds the page: it ' +
    'is converted to blocks and committed as content.json (no index.html is written); where ' +
    'conversion is unavailable the call errors and nothing is created. It ' +
    'uploads no files: its images may use external URLs or media:// refs (media_list). For an ' +
    'image file in the course repo, create the page, upload the file with page_asset_upload, ' +
    'then add the image with page_content_apply. Prefer a blank page and the block tools.',
  scope: 'write',
  roles: OWNER_TEACHER,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    title: z.string().min(1).max(200).describe('Page title (unique per classroom)'),
    html: z
      .string()
      .max(500_000)
      .optional()
      .describe('Initial content as HTML, converted to blocks (defaults to a blank page)'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    // `html` converts on Trigger.dev (the `page-import-convert` task), before
    // anything is created: a conversion that is unavailable, fails or times
    // out is a tool error, and no commit or row is made. Without `html` the
    // page is blank and nothing waits.
    if (args.html != null && !ClassmojiService.pageImport.isPageImportAvailable()) {
      throw new ToolError(
        'internal',
        ClassmojiService.pageImport.PAGE_IMPORT_MESSAGES.unavailable +
          ' Create the page without html and add its content with page_content_apply.',
        'PAGE_IMPORT_UNAVAILABLE'
      );
    }

    try {
      let blocks: unknown[] | undefined;
      if (args.html != null) {
        // The checks createPage would refuse it with (page limit, a title
        // whose path is taken), before a run is spent; mapped below exactly
        // as createPage's own.
        await ClassmojiService.page.preflightCreatePage({
          classroomId: classroom.classroomId,
          title: args.title,
        });
        blocks = await writableConvertedBlocks(
          await ClassmojiService.pageImport.convertHtml(
            { html: args.html, title: args.title },
            { timeoutMs: PAGE_HTML_CONVERT_WAIT_MS }
          )
        );
      }

      // Orchestrated create (shared with both webapp create-page paths):
      // ensure content repo → upload content.json → DB row → manifest refresh.
      const page = await ClassmojiService.page.createPage({
        classroomId: classroom.classroomId,
        title: args.title,
        blocks,
        createdBy: ctx.viewer.userId,
      });

      await writeAudit(ctx, {
        resource_type: 'PAGES',
        resource_id: page.id,
        action: 'CREATE',
        data: { tool: 'page_create', title: args.title },
      });

      return ok({
        success: true,
        page: {
          id: page.id,
          title: page.title,
          slug: page.slug,
          content_path: page.content_path,
          is_draft: page.is_draft,
          is_public: page.is_public,
        },
      });
    } catch (error) {
      if (ClassmojiService.pageImport.isPageImportError(error)) {
        throw new ToolError(
          error.reason === 'too_large' || error.reason === 'title_too_long'
            ? 'invalid_params'
            : 'internal',
          error.message,
          `PAGE_IMPORT_${error.reason.toUpperCase()}`
        );
      }
      // The free plan's page limit: the same sentence the web shows.
      if (hasErrorCode(error, 'PLAN_CONTENT_LIMIT')) {
        throw new ToolError('forbidden', (error as Error).message, undefined, undefined, {
          refusal: 'plan',
        });
      }
      if (isContentPathConflict(error)) {
        throw new ToolError('invalid_params', (error as Error).message);
      }
      if (isUniqueTitleViolation(error)) {
        throw new ToolError('invalid_params', 'A page with this title already exists');
      }
      throw error;
    }
  },
};

interface PageUpdateArgs {
  classroom: string;
  page_id: string;
  title?: string;
  width?: number;
  is_draft?: boolean;
  is_public?: boolean;
  show_in_student_menu?: boolean;
  menu_order?: number;
}

export const pageUpdateTool: ToolDefinition<PageUpdateArgs> = {
  name: 'page_update',
  annotations: { destructive: false, openWorld: true },
  title: 'Update a page',
  description:
    "Updates a course page's metadata: title, layout width, draft/published state (publishing " +
    'notifies students), public visibility, and student-menu placement. Page CONTENT is edited ' +
    'with page_content_apply, not here.',
  scope: 'write',
  roles: OWNER_TEACHER,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    page_id: uuidString().describe('Page id'),
    title: z.string().min(1).max(200).optional().describe('New title (unique per classroom)'),
    width: z.number().int().min(1).max(4).optional().describe('Layout width (1–4, default 2)'),
    is_draft: z
      .boolean()
      .optional()
      .describe('true = draft (hidden from students), false = published'),
    is_public: z.boolean().optional().describe('Whether the page is publicly viewable'),
    show_in_student_menu: z.boolean().optional().describe('Show in the student nav menu'),
    menu_order: z.number().int().min(0).optional().describe('Position in the student menu'),
  },
  handler: async (args, ctx) => {
    const page = await loadPageInClassroom(args.page_id, ctx);

    const updates: Parameters<typeof ClassmojiService.page.quickUpdateRecorded>[1] = {
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.width !== undefined ? { width: args.width } : {}),
      ...(args.is_draft !== undefined ? { is_draft: args.is_draft } : {}),
      ...(args.is_public !== undefined ? { is_public: args.is_public } : {}),
      ...(args.show_in_student_menu !== undefined
        ? { show_in_student_menu: args.show_in_student_menu }
        : {}),
      ...(args.menu_order !== undefined ? { menu_order: args.menu_order } : {}),
    };
    const fields = Object.keys(updates);
    if (fields.length === 0) {
      throw new ToolError('invalid_params', 'Provide at least one field to update');
    }

    try {
      // Which fields this write changed, from the values it replaced (read
      // under the page row's lock): a row only for a change, naming those
      // fields, as the web toggles do. The answer is the same either way.
      const { page: updated, changedFields } = await ClassmojiService.page.quickUpdateRecorded(
        page.id,
        updates
      );

      if (changedFields.length > 0) {
        await writeAudit(ctx, {
          resource_type: 'PAGES',
          resource_id: page.id,
          action: 'UPDATE',
          data: { tool: 'page_update', fields: changedFields },
        });
      }
      // Open live editors show the new title / width at once.
      await notifyLiveMetaChanged('page', page.id, page.classroom_id, {
        ...(args.title !== undefined ? { title: updated.title } : {}),
        ...(args.width !== undefined ? { width: updated.width ?? args.width } : {}),
      });

      return ok({
        success: true,
        page: {
          id: updated.id,
          title: updated.title,
          is_draft: updated.is_draft,
          is_public: updated.is_public,
          show_in_student_menu: updated.show_in_student_menu,
          width: updated.width,
          menu_order: updated.menu_order,
        },
      });
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error as { code?: string }).code === 'P2002'
      ) {
        throw new ToolError('invalid_params', 'A page with this title already exists');
      }
      throw error;
    }
  },
};

interface PageDeleteArgs {
  classroom: string;
  page_id: string;
}

export const pageDeleteTool: ToolDefinition<PageDeleteArgs> = {
  name: 'page_delete',
  annotations: { destructive: true, openWorld: true },
  title: 'Delete a page',
  description:
    "Permanently deletes a course page: removes its folder from the classroom's content repo " +
    '(Github or Gitlab) and deletes the database record. This cannot be undone.',
  scope: 'write',
  roles: OWNER_TEACHER,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    page_id: uuidString().describe('Page id'),
  },
  handler: async (args, ctx) => {
    const page = await loadPageInClassroom(args.page_id, ctx);

    // A live-edited page: checkpoint it and close its editors first.
    await closeLiveDocBeforeDelete('page', page.id, page.classroom_id);

    // Orchestrated delete: GitHub content-repo folder (failure tolerated —
    // logged and skipped inside the service) + DB row + manifest refresh.
    await ClassmojiService.page.deletePage(page.id);

    await writeAudit(ctx, {
      resource_type: 'PAGES',
      resource_id: page.id,
      action: 'DELETE',
      data: { tool: 'page_delete', title: page.title },
    });

    return ok({ success: true, deleted: { id: page.id, title: page.title } });
  },
};

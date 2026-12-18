/**
 * Module (curriculum) tools — module_create / module_update / module_publish /
 * module_item_add / module_item_remove / module_item_move / module_delete /
 * module_reorder.
 *
 * A Module ("Week 3: Recursion") holds two things: an ORDERED CONTENT LIST of
 * pages, slides and forms (ModuleItem rows, what module_item_add writes), and
 * the ASSIGNMENTS that belong to it (`Assignment.module_id`, set by
 * assignment_create, quiz_create and moved by assignment_update or, for a
 * quiz, quiz_update). A repository is neither: it is the storage a REPO
 * assignment submits through and reaches a module only through that
 * assignment, and a quiz reaches a module through its QUIZ assignment.
 * `ModuleItemType.REPOSITORY` and `ModuleItemType.QUIZ` are legacy values
 * nothing writes any more (old rows are read-only and listed nowhere):
 * module_item_add accepts both only to refuse them by name, with the tool
 * that places each instead. Publishing a Module spawns nothing.
 *
 * FORMS ARE THE GATED ITEM TYPE. The forms surface is a Pro feature everywhere
 * else it appears (apps/pages' `assertFormAdmin`, the whole forms tool batch),
 * so attaching a form is gated the same way. The gate runs on its own branch
 * only: a free-tier classroom keeps adding pages and slides exactly as before.
 *
 * Tier confirmed against apps/webapp/app/routes/admin.$class.modules/route.tsx:
 * requireClassroomAdmin — OWNER only.
 *
 * module_delete mirrors the Modules page's Delete (same route, same tier): a
 * module that still owns ASSIGNMENTS is refused, because the foreign key would
 * cascade the delete into their submissions and grades; its content items are
 * only links and go with it. Hidden quiz assignments hold a module too: where
 * the classroom shows no quizzes, its owner cannot see them, so a module whose
 * only assignments are quiz ones is refused with MODULE_HAS_HIDDEN_QUIZZES and
 * the module service's line saying why (module.deleteById's `quizzesHidden`,
 * as the web page does). A module that also owns listed assignments is
 * refused with MODULE_HAS_ASSIGNMENTS naming the listed ones only.
 *
 * module_reorder is the Modules page's three drags in one tool (`kind`): the
 * assignments of a module, the content items of a module, or the modules of
 * the classroom. Each replaces every position of one list at once, so the
 * caller hands over the list in full, as the page does. Where the classroom
 * shows no quizzes the caller was never given the quiz rows, so they are put
 * back where they sit now (withHiddenRows, the helper the page's action uses)
 * before the list reaches a service. Legacy REPOSITORY and QUIZ item rows are
 * not part of the items list: the service orders the content items around
 * them.
 *
 * Backbone (plan §6): module.create / updateForClassroom / setPublished (NOT
 * `publish` — no such method) / addItem / deleteById. The *ForClassroom/classroomId-taking
 * service variants enforce S1 inside packages/services (module AND item
 * target must belong to the classroom); their generic `Error` throws are
 * translated to non-leaking ToolErrors here.
 */

import { ClassmojiService } from '@classmoji/services';
import { withHiddenRows } from '@classmoji/utils';
import type { ModuleItemType } from '@classmoji/database/client';
import type { ServiceAudit } from '@classmoji/services/audit';
import { z } from 'zod';
import { uuidString } from '@classmoji/utils/zod-formats';
import { ToolError } from '../mcp/errors.ts';
import { linksFor } from '../links.ts';
import type { ToolDefinition } from '../mcp/registry.ts';
import { assertProTier } from '../authz/proTier.ts';
import {
  assertRowInClassroom,
  noteServiceAudit,
  ok,
  OWNER_ONLY,
  requireClassroomCtx,
  scopedNotFound,
  serviceActor,
} from './shared.ts';

/**
 * Translate module.service's classroom-scoping throws (generic Errors) into
 * the uniform non-leaking not_found, and Prisma unique violations into a
 * friendly invalid_params.
 */
function translateModuleError(error: unknown): never {
  if (error instanceof Error) {
    if (error.message === 'Module not found in classroom') throw scopedNotFound('Module');
    if (error.message === 'Module item target not found in classroom') {
      throw scopedNotFound('Item target');
    }
    if (error.message === 'Module item not found in classroom') {
      throw scopedNotFound('Module item');
    }
    if (
      error.message === 'That module already has this item' ||
      error.message === 'That item is already in this module' ||
      error.message === 'Repository items cannot be moved' ||
      error.message === ClassmojiService.module.QUIZ_ITEM_REFUSAL
    ) {
      throw new ToolError('invalid_params', error.message);
    }
    if ('code' in error && (error as { code?: string }).code === 'P2002') {
      throw new ToolError(
        'invalid_params',
        'Duplicate: a module with this title (or an identical item) already exists'
      );
    }
  }
  throw error;
}

interface ModuleCreateArgs {
  classroom: string;
  title: string;
  description?: string;
}

export const moduleCreateTool: ToolDefinition<ModuleCreateArgs> = {
  name: 'module_create',
  annotations: { destructive: false },
  title: 'Create a module',
  description:
    'Creates a curriculum module such as "Week 3: Recursion": an ordered list of content ' +
    '(pages, slides, forms) plus the assignments placed in it (assignment_create, or ' +
    'assignment_update with module_id for an existing one). A quiz is placed by its own ' +
    'module_id (quiz_create, quiz_update). Created unpublished. Owner only.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    title: z.string().min(1).max(200).describe('Module title (unique per classroom)'),
    description: z.string().max(2000).optional().describe('Optional description'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    try {
      // The module service records the create (MODULES / CREATE).
      const { module, audit } = await ClassmojiService.module.create(
        classroom.classroomId,
        { title: args.title, description: args.description ?? null },
        serviceActor(ctx, 'module_create')
      );
      noteServiceAudit(ctx, audit);

      return ok({
        success: true,
        module: {
          id: module.id,
          title: module.title,
          slug: module.slug,
          is_published: module.is_published,
          url: linksFor(ctx).module(module.slug),
        },
      });
    } catch (error) {
      translateModuleError(error);
    }
  },
};

interface ModuleUpdateArgs {
  classroom: string;
  module_id: string;
  title: string;
  description?: string;
}

export const moduleUpdateTool: ToolDefinition<ModuleUpdateArgs> = {
  name: 'module_update',
  annotations: { destructive: false },
  title: 'Update a module',
  description: "Updates a module's title and/or description (the slug never changes). Owner only.",
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    module_id: uuidString().describe('Module id'),
    title: z.string().min(1).max(200).describe('New title'),
    description: z.string().max(2000).optional().describe('New description (omit to clear)'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    try {
      // Recorded by the module service when the title or description changed.
      const { module, audit } = await ClassmojiService.module.updateForClassroom(
        args.module_id,
        classroom.classroomId,
        { title: args.title, description: args.description ?? null },
        serviceActor(ctx, 'module_update')
      );
      noteServiceAudit(ctx, audit);

      return ok({
        success: true,
        module: {
          id: module.id,
          title: module.title,
          description: module.description,
          url: linksFor(ctx).module((module as { slug?: string | null }).slug),
        },
      });
    } catch (error) {
      translateModuleError(error);
    }
  },
};

interface ModulePublishArgs {
  classroom: string;
  module_id: string;
  published: boolean;
}

export const modulePublishTool: ToolDefinition<ModulePublishArgs> = {
  name: 'module_publish',
  annotations: { destructive: false },
  title: 'Publish or unpublish a module',
  description:
    'Sets whether a curriculum module is visible to students. Items whose underlying content ' +
    'is unpublished stay hidden regardless. Owner only.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    module_id: uuidString().describe('Module id'),
    published: z.boolean().describe('true to publish, false to unpublish'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    try {
      // Recorded by the module service when the flag changed.
      const { module, audit } = await ClassmojiService.module.setPublished(
        args.module_id,
        args.published,
        classroom.classroomId,
        serviceActor(ctx, 'module_publish')
      );
      noteServiceAudit(ctx, audit);

      return ok({
        success: true,
        module: {
          id: module.id,
          title: module.title,
          is_published: module.is_published,
          url: linksFor(ctx).module((module as { slug?: string | null }).slug),
        },
      });
    } catch (error) {
      translateModuleError(error);
    }
  },
};

interface ModuleItemAddArgs {
  classroom: string;
  module_id: string;
  item_type: 'PAGE' | 'REPOSITORY' | 'QUIZ' | 'SLIDE' | 'FORM';
  target_id: string;
}

export const moduleItemAddTool: ToolDefinition<ModuleItemAddArgs> = {
  name: 'module_item_add',
  annotations: {
    // Appends one ModuleItem row. Nothing is removed: the underlying page,
    // slide or form is untouched, and so is every item already in the module.
    destructive: false,
    // Repeating the call with the same args has no ADDITIONAL effect — the
    // unique (module_id, target_id) constraint means the second attempt is
    // refused (P2002 → invalid_params "Duplicate…") rather than silently
    // appending the same content twice. A retry cannot corrupt the module; it
    // just reports that the item is already there.
    idempotent: true,
    // Purely a database write: no GitHub, no email, no external system.
    openWorld: false,
  },
  title: 'Add an item to a module',
  description:
    'Appends a content item to a module: a page, a slide deck, or a form. The target ' +
    'must belong to the same classroom. A repository is not a module item, so REPOSITORY is ' +
    'refused: a lab sits in a module through its assignment. QUIZ is refused too: a quiz is ' +
    'placed by its own module_id (quiz_create, or quiz_update to move it). To place an existing ' +
    'assignment use assignment_update with module_id; assignment_create adds a NEW gradeable ' +
    'one. Owner only.\n' +
    'A FORM item links one of the classroom’s forms (list_forms / form_create) into the ' +
    'curriculum, so a waitlist, survey, team bid or peer review sits in the week it belongs to ' +
    'rather than as a link somebody has to remember to send. The form’s `closes_at` becomes the ' +
    'item’s due date, so setting one (form_update) is what puts the module row on the schedule. ' +
    'A DRAFT form can be attached — the item is created now and simply stays hidden from members ' +
    'until form_publish. A CLOSED form stays visible on purpose, reading as closed. Attaching a ' +
    'form requires a Pro subscription (the forms surface is Pro everywhere); pages and slides ' +
    'do not.\n' +
    'Adding an item that already sits in another module of the classroom lists it in both; the ' +
    'response names the other modules in `also_in_modules`. To MOVE an item instead use ' +
    'module_item_move, and to take one out use module_item_remove.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    module_id: uuidString().describe('Module id'),
    item_type: z
      .enum(['PAGE', 'REPOSITORY', 'QUIZ', 'SLIDE', 'FORM'])
      .describe(
        'What kind of content the item links. REPOSITORY is refused: to place a lab in a ' +
          'module, move its assignment with assignment_update module_id. QUIZ is refused: use ' +
          'quiz_create or quiz_update with module_id.'
      ),
    target_id: uuidString().describe('Id of the page/slide/form to link'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    // The forms surface is Pro-gated on every other surface it has, so linking
    // a form from a module is gated too. The check runs on its own branch only,
    // outside the try below so a refusal surfaces as `forbidden` rather than
    // being rewritten by translateModuleError. Adding a page or slide is
    // unchanged for a free-tier classroom.
    if (args.item_type === 'FORM') await assertProTier(ctx);

    // A repository is not a module item: it reaches a module through a REPO
    // assignment. Refused before any lookup. The message names the move first,
    // because the caller usually holds a lab that already has its assignment,
    // and assignment_create there would add a second gradebook entry.
    if (args.item_type === 'REPOSITORY') {
      throw new ToolError(
        'invalid_params',
        'REPOSITORY is not a module item: a repository sits in a module through its ' +
          'assignments. To place an existing assignment in this module, call assignment_update ' +
          'with module_id (list_repos shows each assignment and the module it is in). Use ' +
          'assignment_create only for a NEW assignment: it adds another gradeable entry.'
      );
    }
    // Nor is a quiz: it sits in a module through its own assignment, which the
    // quiz tools place. Refused by name before any lookup, so it says nothing
    // about any quiz.
    if (args.item_type === 'QUIZ') {
      throw new ToolError(
        'invalid_params',
        'QUIZ is not a module item: a quiz is placed in a module by its own module_id. Use ' +
          'quiz_create with module_id for a new quiz, or quiz_update with module_id to move one.'
      );
    }

    try {
      // The module service records the new item (MODULE_ITEM / CREATE).
      const { item, audit } = await ClassmojiService.module.addItem(
        args.module_id,
        args.item_type as Exclude<ModuleItemType, 'REPOSITORY' | 'QUIZ'>,
        args.target_id,
        classroom.classroomId,
        serviceActor(ctx, 'module_item_add')
      );
      noteServiceAudit(ctx, audit);

      const alsoIn = await ClassmojiService.module.findOtherModulesHolding(
        args.item_type as Exclude<ModuleItemType, 'REPOSITORY' | 'QUIZ'>,
        args.target_id,
        args.module_id,
        classroom.classroomId
      );

      return ok({
        success: true,
        item: { id: item.id, item_type: item.item_type, position: item.position },
        ...(alsoIn.length > 0
          ? {
              also_in_modules: alsoIn,
              warning:
                'This item is now listed in more than one module. To keep it in one place, ' +
                'remove the other entry with module_item_remove (list_modules shows each ' +
                'item id), or use module_item_move next time.',
            }
          : {}),
      });
    } catch (error) {
      translateModuleError(error);
    }
  },
};

interface ModuleItemRemoveArgs {
  classroom: string;
  item_id: string;
}

export const moduleItemRemoveTool: ToolDefinition<ModuleItemRemoveArgs> = {
  name: 'module_item_remove',
  // Deletes one ModuleItem row. The page, slide or form it linked is untouched.
  annotations: { destructive: true, idempotent: false, openWorld: false },
  title: 'Remove an item from a module',
  description:
    'Removes a page, slide deck or form from a module, by the item `id` that list_modules ' +
    'shows on each module item. Only the link is removed: the page, slide or form itself is ' +
    'untouched and can be added again with module_item_add. Assignments are not module items; ' +
    'move them with assignment_update module_id. Owner only.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    item_id: uuidString().describe('Module item id (the `id` on an item in list_modules)'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    try {
      // The module service records the removal (MODULE_ITEM / DELETE).
      const { item, audit } = await ClassmojiService.module.removeItem(
        args.item_id,
        classroom.classroomId,
        serviceActor(ctx, 'module_item_remove')
      );
      noteServiceAudit(ctx, audit);

      return ok({ success: true, removed: { id: item.id, module_id: item.module_id } });
    } catch (error) {
      translateModuleError(error);
    }
  },
};

interface ModuleItemMoveArgs {
  classroom: string;
  item_id: string;
  module_id: string;
}

export const moduleItemMoveTool: ToolDefinition<ModuleItemMoveArgs> = {
  name: 'module_item_move',
  annotations: {
    // Changes which module one row belongs to; nothing is removed.
    destructive: false,
    // Repeating the call finds the item already in the target and is refused.
    idempotent: true,
    openWorld: false,
  },
  title: 'Move an item to another module',
  description:
    'Moves a page, slide deck or form to the END of another module of the classroom, by the ' +
    'item `id` that list_modules shows. The item leaves the module it was in, which closes up ' +
    'behind it; use module_reorder afterwards to place it elsewhere in the target. The response ' +
    'gives `moved_from_module_id`. Refused when the target module already lists the same page, ' +
    'slide or form. Assignments move with assignment_update module_id, quizzes with quiz_update ' +
    'module_id. Owner only.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    item_id: uuidString().describe('Module item id (the `id` on an item in list_modules)'),
    module_id: uuidString().describe('Module to move the item into'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    try {
      // The module service records the move (MODULE_ITEM / UPDATE).
      const { item: moved, audit } = await ClassmojiService.module.moveItemToModuleEnd(
        args.item_id,
        args.module_id,
        classroom.classroomId,
        serviceActor(ctx, 'module_item_move')
      );
      noteServiceAudit(ctx, audit);

      return ok({
        success: true,
        item: { id: moved.id, item_type: moved.item_type, position: moved.position },
        module_id: args.module_id,
        moved_from_module_id: moved.from_module_id,
      });
    } catch (error) {
      translateModuleError(error);
    }
  },
};

interface ModuleDeleteArgs {
  classroom: string;
  module_id: string;
}

export const moduleDeleteTool: ToolDefinition<ModuleDeleteArgs> = {
  name: 'module_delete',
  // Removes the module and its item rows for good. Database only: nothing on
  // GitHub, no notification.
  annotations: { destructive: true, idempotent: false, openWorld: false },
  title: 'Delete a module',
  description:
    'Permanently deletes a module that owns no assignments. Owner only. A module that still ' +
    'owns assignments is refused and nothing is deleted: move them to another module first ' +
    '(assignment_update with module_id; a quiz with quiz_update module_id), or delete a REPO ' +
    'one (assignment_delete); ' +
    'list_modules shows what a module owns. Quiz assignments the class does not show hold it ' +
    'too (MODULE_HAS_HIDDEN_QUIZZES). The module’s content items go with it and are counted in the ' +
    'response: they are only its links to pages, slides and forms, and the pages, ' +
    'slides and forms themselves are untouched. THIS CANNOT BE UNDONE: the module and ' +
    'the order of its items are gone. A published module is deleted like any other, so ' +
    'students stop seeing it. Use it to clear out a module left empty once its assignments ' +
    'were moved elsewhere.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    module_id: uuidString().describe('Module id (see list_modules)'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    // S1: the module with what it owns, verified against the authorized
    // classroom. Missing and foreign get the same not_found.
    const module = await ClassmojiService.module.findById(args.module_id);
    assertRowInClassroom(module, module?.classroom_id, ctx, 'Module');

    // What this caller can see of it. A classroom that shows no quizzes lists
    // no quiz assignment (list_modules), so none may be named or counted here.
    // Asked only when a quiz assignment is present.
    const quizzesHidden =
      module.assignments.some(a => a.type === 'QUIZ') &&
      !(await ClassmojiService.entitlement.quizzesVisible(classroom.classroomId));
    const listed = module.assignments.filter(a => !(quizzesHidden && a.type === 'QUIZ'));
    const hiddenQuizzes = listed.length < module.assignments.length;

    // Held back only by quiz assignments its owner cannot see: the module
    // looks empty to them, so the refusal is the service's own line saying
    // why (no quiz named or counted), as on the web Modules page.
    const refuseHiddenQuizzes = (): never => {
      throw new ToolError(
        'invalid_params',
        ClassmojiService.module.MODULE_HIDDEN_QUIZZES_MESSAGE,
        'MODULE_HAS_HIDDEN_QUIZZES'
      );
    };
    // While the module owns listed assignments: only those are named and
    // counted. When it also holds quiz ones the class does not show, the
    // refusal says so (none named or counted), so a client does not move the
    // listed ones expecting the retry to pass: it would get the line above.
    const refuseOwned = (): never => {
      const quizMove = listed.some(a => a.type === 'QUIZ')
        ? '; a quiz with quiz_update module_id'
        : '';
      const next = hiddenQuizzes
        ? `. Moving them is not enough: ${ClassmojiService.module.MODULE_HIDDEN_QUIZZES_MESSAGE}`
        : ', then retry.';
      throw new ToolError(
        'invalid_params',
        `This module still owns ${listed.length} assignment(s), so nothing was deleted. Move ` +
          `each to another module (assignment_update with module_id${quizMove})${next} A ` +
          'REPO assignment can be deleted instead (assignment_delete).',
        'MODULE_HAS_ASSIGNMENTS',
        { assignments: listed.map(a => ({ id: a.id, title: a.title, type: a.type })) }
      );
    };
    if (listed.length > 0) refuseOwned();
    if (hiddenQuizzes) refuseHiddenQuizzes();

    try {
      // The module service records the delete (MODULES / DELETE: title, slug,
      // was_published, the true items_removed).
      const deleted = await ClassmojiService.module.deleteById(
        module.id,
        classroom.classroomId,
        { quizzesHidden },
        serviceActor(ctx, 'module_delete')
      );
      noteServiceAudit(ctx, deleted.audit);
    } catch (error) {
      if (error instanceof Error) {
        // The service re-checks under a lock: an assignment moved in, or the
        // module deleted, since the read above.
        if (error.message === 'Module not found in classroom') throw scopedNotFound('Module');
        if (ClassmojiService.module.isHiddenQuizzesRefusal(error)) refuseHiddenQuizzes();
        if (error.message === 'Module still has assignments') {
          throw new ToolError(
            'invalid_params',
            'An assignment was moved into this module while the delete ran, so nothing was ' +
              'deleted. Check list_modules and retry.',
            'MODULE_HAS_ASSIGNMENTS'
          );
        }
      }
      throw error;
    }

    // Legacy QUIZ items are listed for nobody (a quiz is in a module through
    // its assignment), so they are not counted in the reply either.
    const itemsRemoved = module.items.filter(item => item.item_type !== 'QUIZ').length;

    return ok({
      success: true,
      deleted_module_id: module.id,
      title: module.title,
      items_removed: itemsRemoved,
    });
  },
};

type ReorderKind = 'ASSIGNMENTS' | 'ITEMS' | 'MODULES';

interface ModuleReorderArgs {
  classroom: string;
  kind: ReorderKind;
  module_id?: string;
  ordered_ids: string[];
}

/** One row of a list being reordered, as the caller may see it (or not). */
interface ReorderRow {
  id: string;
  title: string | null;
  hidden: boolean;
}

const REORDER_NOUN: Record<ReorderKind, string> = {
  ASSIGNMENTS: 'assignment of the module',
  ITEMS: 'content item of the module',
  MODULES: 'module of the classroom',
};

/**
 * `ordered` has to be exactly the rows the caller can see, each once. Anything
 * else is refused before a service runs, naming what is off: the rows left out
 * (with titles — they are the caller's own list), and the ids that are not in
 * the list, echoed back as sent. A hidden row is not in `visible`, so an id of
 * one is "not in the list" like any stranger: nothing here confirms it exists.
 */
function assertFullOrder(kind: ReorderKind, visible: ReorderRow[], ordered: string[]): void {
  const seen = new Set<string>();
  const repeats = new Set<string>();
  for (const id of ordered) (seen.has(id) ? repeats : seen).add(id);
  const duplicated = [...repeats];
  const visibleIds = new Set(visible.map(row => row.id));
  const unknown = [...seen].filter(id => !visibleIds.has(id));
  const missing = visible.filter(row => !seen.has(row.id));
  if (duplicated.length === 0 && unknown.length === 0 && missing.length === 0) return;

  const parts = [
    missing.length > 0 ? `${missing.length} left out` : null,
    unknown.length > 0 ? `${unknown.length} not in the list` : null,
    duplicated.length > 0 ? `${duplicated.length} given more than once` : null,
  ].filter(Boolean);
  throw new ToolError(
    'invalid_params',
    `ordered_ids must name every ${REORDER_NOUN[kind]} exactly once (see list_modules): ` +
      `${parts.join(', ')}. Nothing was reordered.`,
    'ORDER_MISMATCH',
    {
      missing: missing.map(row => ({ id: row.id, title: row.title })),
      unknown,
      duplicated,
    }
  );
}

export const moduleReorderTool: ToolDefinition<ModuleReorderArgs> = {
  name: 'module_reorder',
  annotations: {
    // Rewrites positions only: nothing is added, removed or moved between
    // modules.
    destructive: false,
    // The same list twice leaves the same order.
    idempotent: true,
    openWorld: false,
  },
  title: 'Reorder modules, or a module’s assignments or items',
  description:
    'Sets the display order of one list, as dragging does on the Modules page. Owner only. ' +
    '`kind` picks the list: ASSIGNMENTS (the assignments of module_id), ITEMS (the content ' +
    'items of module_id: its pages, slides and forms) or MODULES (the modules of the ' +
    'classroom; omit module_id). ordered_ids is the WHOLE list in its new order, every id ' +
    'exactly once: assignment ids, module item ids (the `id` of an entry in `items`, not its ' +
    'target_id) or module ids, all from list_modules. A partial list is refused, naming what ' +
    'was left out, and nothing is reordered. Only the order changes; students see the new ' +
    'order at once. It does not move anything between modules: assignment_update with ' +
    'module_id does that (the assignment lands last; reorder afterwards), and module_item_move ' +
    'moves a page, slide or form likewise; module_item_remove takes one out. Items of type ' +
    'REPOSITORY are legacy rows that cannot be reordered: leave them out of an ITEMS list.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    kind: z
      .enum(['ASSIGNMENTS', 'ITEMS', 'MODULES'])
      .describe('Which list to reorder: a module’s ASSIGNMENTS or ITEMS, or the MODULES'),
    module_id: uuidString()
      .optional()
      .describe('The module whose list is reordered. Required for ASSIGNMENTS and ITEMS'),
    ordered_ids: z
      .array(uuidString())
      .min(1)
      .max(500)
      .describe('Every id of the list, once each, in the new order (first = top)'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    const { kind, ordered_ids: ordered } = args;

    let rows: ReorderRow[];
    let moduleId: string | null = null;
    // The service call for this kind, given the full list. Each service
    // records the reorder when the order changed (MODULES / UPDATE, `kind`,
    // the moved rows and their new places).
    const actor = serviceActor(ctx, 'module_reorder');
    let apply: (full: string[]) => Promise<{ audit: ServiceAudit }>;

    if (kind === 'MODULES') {
      if (args.module_id !== undefined) {
        throw new ToolError(
          'invalid_params',
          'module_id does not apply to kind MODULES: the list is the classroom’s modules.'
        );
      }
      const modules = await ClassmojiService.module.listModuleContentsForClassroom(
        classroom.classroomId
      );
      rows = modules.map(m => ({ id: m.id, title: m.title, hidden: false }));
      apply = full => ClassmojiService.module.reorderModules(classroom.classroomId, full, actor);
    } else {
      if (args.module_id === undefined) {
        throw new ToolError('invalid_params', `module_id is required for kind ${kind}.`);
      }
      // S1: the module with what it owns, verified against the authorized
      // classroom. Missing and foreign get the same not_found.
      const module = await ClassmojiService.module.findById(args.module_id);
      assertRowInClassroom(module, module?.classroom_id, ctx, 'Module');
      moduleId = module.id;

      // The rows list_modules does not show this caller: quiz assignments
      // where the classroom shows no quizzes. Asked only when the list holds
      // one.
      const quizzesHidden =
        kind === 'ASSIGNMENTS' &&
        module.assignments.some(a => a.type === 'QUIZ') &&
        !(await ClassmojiService.entitlement.quizzesVisible(classroom.classroomId));

      if (kind === 'ASSIGNMENTS') {
        rows = module.assignments.map(a => ({
          id: a.id,
          title: a.title,
          hidden: quizzesHidden && a.type === 'QUIZ',
        }));
        apply = full =>
          ClassmojiService.assignment.reorderInModule(
            module.id,
            full,
            classroom.classroomId,
            actor
          );
      } else {
        // Legacy REPOSITORY and QUIZ items are not in the content list (a
        // repository and a quiz sit in a module through an assignment): the
        // service orders the content items around them, so they are neither
        // listed here nor accepted.
        const isLegacy = (item: { item_type: string }) =>
          item.item_type === 'REPOSITORY' || item.item_type === 'QUIZ';
        const named = module.items.filter(item => isLegacy(item) && ordered.includes(item.id));
        if (named.length > 0) {
          throw new ToolError(
            'invalid_params',
            `${named.length} of the ordered_ids are legacy items, which cannot be ` +
              'reordered. Leave them out and send the other content items. Nothing was reordered.',
            'LEGACY_ITEM',
            { legacy_item_ids: named.map(item => item.id) }
          );
        }
        rows = module.items
          .filter(item => !isLegacy(item))
          .map(item => {
            const target = item.page ?? item.slide ?? item.form ?? null;
            return {
              id: item.id,
              title: item.page?.title ?? item.slide?.title ?? item.form?.title ?? null,
              // Hidden from this caller, as list_modules hides it: a row whose
              // target is not in this classroom (the service lists that row
              // too, so it has to go back in, but nothing here may name it).
              hidden: target?.classroom_id !== classroom.classroomId,
            };
          });
        apply = full =>
          ClassmojiService.module.reorderItems(module.id, full, classroom.classroomId, actor);
      }
    }

    const visible = rows.filter(row => !row.hidden);
    assertFullOrder(kind, visible, ordered);
    // The services take the full list: hidden rows go back where they sit now.
    try {
      const { audit } = await apply(withHiddenRows(rows, ordered));
      noteServiceAudit(ctx, audit);
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === 'Module not found in classroom') throw scopedNotFound('Module');
        // The list changed between the read above and the write (a move, an
        // add or a delete landed in between). The service refuses a stale list
        // ('Ordered … must match …'); a row that leaves between ITS read and
        // its batch makes one update match nothing (P2025), and a batch that
        // crosses a move's renumbering can be the one Postgres aborts (P2034).
        // Each rolls the whole batch back.
        const code = (error as { code?: unknown }).code;
        if (error.message.startsWith('Ordered ') || code === 'P2025' || code === 'P2034') {
          throw new ToolError(
            'invalid_params',
            'The list changed while the reorder ran, so nothing was reordered. Read ' +
              'list_modules again and retry.',
            'ORDER_MISMATCH'
          );
        }
      }
      throw error;
    }

    const titles = new Map(visible.map(row => [row.id, row.title]));
    return ok({
      success: true,
      kind,
      ...(moduleId ? { module_id: moduleId } : {}),
      // In the new order. No position number: the array is the order, and a
      // number here would not match list_modules where it lists rows this
      // list leaves out (legacy items).
      order: ordered.map(id => ({ id, title: titles.get(id) ?? null })),
    });
  },
};

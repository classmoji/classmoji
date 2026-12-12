import { useMemo, useState } from 'react';
import { useFetcher, useLocation, useParams } from 'react-router';
import { namedAction } from '~/utils/namedAction.server';
import { IconPlus } from '@tabler/icons-react';
import { Button } from '@classmoji/ui-components';

import { SearchInput, ButtonNew, RequireRole } from '~/components';
import { useDragReorder, dragRowClass } from '~/hooks';
import { ClassmojiService } from '@classmoji/services';
import { isScopedId, isScopedIdList } from '@classmoji/services/scoped-id';
import type { ModuleItemType } from '@classmoji/database/client';
import { requireClassroomAdmin } from '~/utils/routeAuth.server';
import { assertClassroomMutationAllowed } from '~/utils/helpers';
import { auditActor } from '~/utils/auditActor.server';
import { loadQuizzesVisible } from '~/utils/classroomProFlag.server';
import ModuleCard, { type ModuleCardData } from '~/components/features/modules/ModuleCard';
import { itemLabel } from '~/components/features/modules/moduleItemMeta';
import { normalizeModuleQuery, searchModule } from '~/components/features/modules/moduleSearch';
import { assignmentTarget } from '~/components/features/assignments/AssignmentsTable';
import {
  useCourseworkDrag,
  type CourseworkMove,
} from '~/components/features/modules/useCourseworkDrag';
import ModuleFormModal from './ModuleFormModal';
import {
  forStaffPage,
  fullAssignmentOrder,
  fullItemOrder,
  ownsUnlistedAssignments,
  quizzesHiddenIn,
} from './quizRows.server';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const { class: classSlug } = params;

  const { classroom } = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'REPOSITORIES',
    action: 'view_modules',
  });

  // Every module with everything it owns, plus what the pickers may add.
  const [modules, candidates, allAssignments, repositories, tags, quizzesVisible] =
    await Promise.all([
      ClassmojiService.module.listModuleContentsForClassroom(classroom.id),
      ClassmojiService.module.getCandidateContent(classroom.id),
      ClassmojiService.assignment.listForClassroom(classroom.id),
      ClassmojiService.repository.findByClassroomId(classroom.id),
      ClassmojiService.organizationTag.findByClassroomId(classroom.id),
      loadQuizzesVisible(classroom.id),
    ]);

  // A classroom without quizzes (not Pro, or switched off) shows no trace of
  // them: its quiz items, quiz assignments and quiz candidates never leave the
  // loader, and `quizzesVisible` drops the quiz entries from the card menus.
  return {
    modules: modules.map(m => forStaffPage(m, quizzesVisible)),
    candidates: quizzesVisible ? candidates : { ...candidates, quizzes: [] },
    quizzesVisible,
    // A REPO assignment may submit through any repository in the classroom.
    repositories: repositories.map(r => ({
      id: r.id,
      title: r.title,
      slug: r.slug,
      type: r.type,
      is_published: r.is_published,
    })),
    slidesUrl: process.env.SLIDES_URL || 'http://localhost:6500',
    // Team tags, for an instructor-assigned team assignment created from a card.
    tags: tags.map(t => ({ id: t.id, name: t.name })),
    // A form binds to at most one assignment in the classroom. (A quiz's
    // assignment is made with the quiz, in the quiz form.)
    boundFormIds: allAssignments.map(a => a.form_id).filter(Boolean) as string[],
  };
};

export const action = async ({ params, request }: Route.ActionArgs) => {
  const { class: classSlug } = params;

  const gate = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'REPOSITORIES',
    action: 'manage_modules',
  });
  const { classroom, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId: gate.userId, classroom, role: membership?.role },
    'web:admin.modules'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  // A JSON body can carry any value: each intent checks the ids it uses (a
  // string id, or a list of them) before it calls a service. A `null` body
  // reads as an empty one.
  const data = ((await request.json()) ?? {}) as {
    id?: unknown;
    title?: string;
    description?: string | null;
    isPublished?: boolean;
    isPublic?: boolean;
    moduleId?: unknown;
    itemType?: ModuleItemType;
    targetId?: unknown;
    moduleItemId?: unknown;
    orderedItemIds?: unknown;
    orderedModuleIds?: unknown;
    orderedAssignmentIds?: unknown;
    assignmentId?: unknown;
    toModuleId?: unknown;
  };
  // An ordering left out is an empty one, as before.
  const orderOf = (value: unknown) => value ?? [];

  return namedAction(request, {
    async create() {
      try {
        const { module } = await ClassmojiService.module.create(
          classroom.id,
          { title: data.title!, description: data.description },
          await auditActor(request, gate, 'web:modules.create')
        );
        return { success: 'Module created', module };
      } catch (error: unknown) {
        console.error('Module create error:', error);
        return { error: 'Failed to create module. A module with this title may already exist.' };
      }
    },
    async update() {
      const { id } = data;
      if (!isScopedId(id)) return { error: 'Failed to update module. Please try again.' };
      try {
        await ClassmojiService.module.updateForClassroom(
          id,
          classroom.id,
          { title: data.title!, description: data.description },
          await auditActor(request, gate, 'web:modules.update')
        );
        return { success: 'Module updated' };
      } catch (error: unknown) {
        console.error('Module update error:', error);
        return { error: 'Failed to update module. Please try again.' };
      }
    },
    async delete() {
      const { id } = data;
      if (!isScopedId(id)) return { error: 'Failed to delete module. Please try again.' };
      try {
        // A module that owns assignments is refused, hidden quiz ones
        // included; the service says why when those are all it holds.
        await ClassmojiService.module.deleteById(
          id,
          classroom.id,
          { quizzesHidden: await quizzesHiddenIn(classroom.id) },
          await auditActor(request, gate, 'web:modules.delete')
        );
        return { success: 'Module deleted' };
      } catch (error: unknown) {
        console.error('Module delete error:', error);
        // Held only by quizzes this class does not show: to its owner the
        // module looks empty, so the service's line says what holds it.
        if (ClassmojiService.module.isHiddenQuizzesRefusal(error)) return { error: error.message };
        const message = error instanceof Error ? error.message : '';
        const failed = { error: 'Failed to delete module. Please try again.' };
        if (!message.includes('still has')) return failed;
        // The page offers Delete only for a module that owns no assignments,
        // so this is a page loaded before that changed. A module that owns
        // some the page does not list gets a line naming none.
        try {
          return {
            error: (await ownsUnlistedAssignments(classroom.id, id))
              ? 'This module can’t be deleted.'
              : 'Move or delete this module’s assignments first.',
          };
        } catch (lookupError: unknown) {
          console.error('Module delete lookup error:', lookupError);
          return failed;
        }
      }
    },
    async setPublished() {
      const { id } = data;
      if (!isScopedId(id)) {
        return { error: 'Failed to update module visibility. Please try again.' };
      }
      try {
        await ClassmojiService.module.setPublished(
          id,
          !!data.isPublished,
          classroom.id,
          await auditActor(request, gate, 'web:modules.set_published')
        );
        return {
          success: data.isPublished
            ? 'Module published to students'
            : 'Module hidden from students',
        };
      } catch (error: unknown) {
        console.error('Module setPublished error:', error);
        return { error: 'Failed to update module visibility. Please try again.' };
      }
    },
    async setPublic() {
      const { id } = data;
      if (!isScopedId(id)) {
        return { error: 'Failed to update module site visibility. Please try again.' };
      }
      try {
        await ClassmojiService.module.setPublic(
          id,
          !!data.isPublic,
          classroom.id,
          await auditActor(request, gate, 'web:modules.set_public')
        );
        return {
          success: data.isPublic
            ? 'Module shown on the course website'
            : 'Module hidden from the course website',
        };
      } catch (error: unknown) {
        console.error('Module setPublic error:', error);
        return { error: 'Failed to update module site visibility. Please try again.' };
      }
    },
    async addItem() {
      // A quiz sits in a module through its assignment, set in the quiz form;
      // a page loaded before that changed is refused here.
      if (data.itemType === 'QUIZ') {
        return { error: 'Add a quiz from the quiz form.' };
      }
      const { moduleId, targetId } = data;
      if (!isScopedId(moduleId) || !isScopedId(targetId)) {
        return { error: 'Failed to add item. It may already be in this module.' };
      }
      try {
        await ClassmojiService.module.addItem(
          moduleId,
          // A repository reaches a module only through a REPO assignment, not
          // as an item; the service refuses REPOSITORY at runtime as well.
          data.itemType! as Exclude<ModuleItemType, 'REPOSITORY'>,
          targetId,
          classroom.id,
          await auditActor(request, gate, 'web:modules.add_item')
        );
        return { success: 'Item added to module' };
      } catch (error: unknown) {
        console.error('Module addItem error:', error);
        return { error: 'Failed to add item. It may already be in this module.' };
      }
    },
    async removeItem() {
      const { moduleItemId } = data;
      if (!isScopedId(moduleItemId)) return { error: 'Failed to remove item. Please try again.' };
      try {
        await ClassmojiService.module.removeItem(
          moduleItemId,
          classroom.id,
          await auditActor(request, gate, 'web:modules.remove_item')
        );
        return { success: 'Item removed from module' };
      } catch (error: unknown) {
        console.error('Module removeItem error:', error);
        return { error: 'Failed to remove item. Please try again.' };
      }
    },
    async reorderItems() {
      const { moduleId } = data;
      const ordered = orderOf(data.orderedItemIds);
      if (!isScopedId(moduleId) || !isScopedIdList(ordered)) {
        return { error: 'Failed to reorder items. Please try again.' };
      }
      try {
        await ClassmojiService.module.reorderItems(
          moduleId,
          await fullItemOrder(classroom.id, moduleId, ordered),
          classroom.id,
          await auditActor(request, gate, 'web:modules.reorder_items')
        );
        return { success: 'Module order updated' };
      } catch (error: unknown) {
        console.error('Module reorderItems error:', error);
        return { error: 'Failed to reorder items. Please try again.' };
      }
    },
    async reorderAssignments() {
      const { moduleId } = data;
      const ordered = orderOf(data.orderedAssignmentIds);
      if (!isScopedId(moduleId) || !isScopedIdList(ordered)) {
        return { error: 'Failed to reorder assignments. Please try again.' };
      }
      try {
        await ClassmojiService.assignment.reorderInModule(
          moduleId,
          await fullAssignmentOrder(classroom.id, moduleId, ordered),
          classroom.id,
          await auditActor(request, gate, 'web:modules.reorder_assignments')
        );
        return { success: 'Module order updated' };
      } catch (error: unknown) {
        console.error('Module reorderAssignments error:', error);
        return { error: 'Failed to reorder assignments. Please try again.' };
      }
    },
    async moveItem() {
      const { moduleItemId, toModuleId } = data;
      const ordered = orderOf(data.orderedItemIds);
      if (!isScopedId(moduleItemId) || !isScopedId(toModuleId) || !isScopedIdList(ordered)) {
        return { error: 'Failed to move the item. Please try again.' };
      }
      try {
        await ClassmojiService.module.moveItemToModule(
          moduleItemId,
          toModuleId,
          await fullItemOrder(classroom.id, toModuleId, ordered),
          classroom.id,
          await auditActor(request, gate, 'web:modules.move_item')
        );
        return { success: 'Item moved' };
      } catch (error: unknown) {
        console.error('Module moveItem error:', error);
        const message = error instanceof Error ? error.message : '';
        return {
          error: message.includes('already has')
            ? message
            : 'Failed to move the item. Please try again.',
        };
      }
    },
    async moveAssignment() {
      const { assignmentId, toModuleId } = data;
      const ordered = orderOf(data.orderedAssignmentIds);
      if (!isScopedId(assignmentId) || !isScopedId(toModuleId) || !isScopedIdList(ordered)) {
        return { error: 'Failed to move the assignment. Please try again.' };
      }
      try {
        await ClassmojiService.assignment.moveToModule(
          assignmentId,
          toModuleId,
          await fullAssignmentOrder(classroom.id, toModuleId, ordered),
          classroom.id,
          await auditActor(request, gate, 'web:modules.move_assignment')
        );
        return { success: 'Assignment moved' };
      } catch (error: unknown) {
        console.error('Module moveAssignment error:', error);
        return { error: 'Failed to move the assignment. Please try again.' };
      }
    },
    async reorderModules() {
      const ordered = orderOf(data.orderedModuleIds);
      if (!isScopedIdList(ordered))
        return { error: 'Failed to reorder modules. Please try again.' };
      try {
        await ClassmojiService.module.reorderModules(
          classroom.id,
          ordered,
          await auditActor(request, gate, 'web:modules.reorder_modules')
        );
        return { success: 'Modules reordered' };
      } catch (error: unknown) {
        console.error('Module reorderModules error:', error);
        return { error: 'Failed to reorder modules. Please try again.' };
      }
    },
  });
};

/**
 * The Modules page is the coursework workspace: one expandable card per
 * module, expanded by default, showing and managing its repositories,
 * assignments and content in place. Nothing needs the module detail page.
 */
const ModulesIndex = ({ loaderData }: Route.ComponentProps) => {
  const { modules, candidates, repositories, slidesUrl, boundFormIds, tags, quizzesVisible } =
    loaderData;
  const { class: classSlug } = useParams();
  const orderFetcher = useFetcher<{ success?: string; error?: string }>();
  // The module the last coursework drag landed in: its card shows how the
  // move went. A module reorder has no card, so it clears this.
  const [moveTarget, setMoveTarget] = useState<string | null>(null);
  const moveResult = orderFetcher.state === 'idle' ? orderFetcher.data : undefined;
  const [query, setQuery] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  // The assistant section renders this same page read-only. The URL is the
  // authority: /admin is OWNER-gated in the loader, so being here at all is
  // the permission. The create buttons below already gate on RequireRole; this
  // is what turns off the rest — dragging and every control inside a card.
  const canEdit = useLocation().pathname.split('/')[1] === 'admin';
  // Every module starts expanded; the user collapses what they are done with.
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const cards = modules as unknown as ModuleCardData[];
  const searching = Boolean(query.trim());

  // Cards are dragged into order on the page. A reorder rewrites every
  // position at once, so it has to see the whole list: dragging is off while a
  // search hides part of it.
  const drag = useDragReorder(
    cards,
    orderedModuleIds => {
      setMoveTarget(null);
      orderFetcher.submit(JSON.stringify({ orderedModuleIds }), {
        method: 'post',
        action: `/admin/${classSlug}/modules?/reorderModules`,
        encType: 'application/json',
      });
    },
    !searching && canEdit
  );

  // Search by title: the module's own, or any row it shows — a content item's
  // title, or an assignment's title and the repository, quiz or form it submits
  // through (moduleSearch.ts). A module matched by its title shows all its rows;
  // one matched by rows shows just those, opened.
  const matches = useMemo(() => {
    const q = normalizeModuleQuery(query);
    const out = new Map<string, { items: Set<string>; assignments: Set<string> } | null>();
    if (!q) return out;
    for (const m of cards) {
      const result = searchModule(
        {
          title: m.title,
          // Legacy REPOSITORY items are never shown, so they never match.
          items: m.items.filter(i => i.item_type !== 'REPOSITORY'),
          assignments: m.assignments,
        },
        q,
        item => [itemLabel(item)],
        a => [a.title, assignmentTarget(a)]
      );
      if (!result) continue;
      out.set(
        m.id,
        result.wholeModule
          ? null
          : {
              items: new Set(result.items.map(i => i.id)),
              assignments: new Set(result.assignments.map(a => a.id)),
            }
      );
    }
    return out;
  }, [cards, query]);

  const filtered = useMemo(
    () => (searching ? drag.ordered.filter(m => matches.has(m.id)) : drag.ordered),
    [drag.ordered, matches, searching]
  );

  // The rows every card holds, in one place: a page or an assignment dragged
  // out of one module and into another is a single gesture across two cards,
  // so the page owns that state rather than each card owning its own list.
  // Legacy REPOSITORY items are a pre-assignment pointer nobody renders.
  const lists = useMemo(
    () =>
      cards.map(m => ({
        id: m.id,
        content: m.items.filter(i => i.item_type !== 'REPOSITORY'),
        assignments: m.assignments,
      })),
    [cards]
  );

  const submitMove = ({ scope, rowId, toModuleId, orderedIds }: CourseworkMove) => {
    setMoveTarget(toModuleId);
    orderFetcher.submit(
      JSON.stringify(
        scope === 'content'
          ? { moduleItemId: rowId, toModuleId, orderedItemIds: orderedIds }
          : { assignmentId: rowId, toModuleId, orderedAssignmentIds: orderedIds }
      ),
      {
        method: 'post',
        action: `/admin/${classSlug}/modules?/${scope === 'content' ? 'moveItem' : 'moveAssignment'}`,
        encType: 'application/json',
      }
    );
  };

  // Rows are dragged into a full list's order; a search hides some of each
  // card's rows, so row dragging is off while searching, like module dragging.
  const coursework = useCourseworkDrag({
    lists,
    onMove: submitMove,
    enabled: canEdit && !searching,
    result: moveResult,
  });
  const allCollapsed = filtered.length > 0 && filtered.every(m => collapsed.has(m.id));

  const toggle = (id: string) =>
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const formSet = useMemo(() => new Set(boundFormIds), [boundFormIds]);

  return (
    <div className="min-h-full relative">
      <div className="flex flex-col gap-3 mt-2 mb-4 sm:flex-row sm:items-center sm:justify-between">
        <h1 className="text-lg font-semibold text-ink-1">Modules</h1>

        <div className="flex items-center gap-3">
          <SearchInput
            query={query}
            setQuery={setQuery}
            placeholder="Search modules and items"
            className="flex-1 min-w-0 sm:grow-0 sm:basis-56"
          />
          {/* Matches are always shown open, so collapsing waits for the search to clear. */}
          {!searching && (
            <Button
              onClick={() =>
                setCollapsed(allCollapsed ? new Set() : new Set(filtered.map(m => m.id)))
              }
            >
              {allCollapsed ? 'Expand all' : 'Collapse all'}
            </Button>
          )}
          <RequireRole roles={['OWNER']}>
            <ButtonNew action={() => setFormOpen(true)}>New module</ButtonNew>
          </RequireRole>
        </div>
      </div>
      <div className="flex flex-col gap-3">
        {filtered.map(m => (
          <ModuleCard
            key={m.id}
            module={m}
            searchMatch={searching ? matches.get(m.id) : null}
            index={drag.ordered.indexOf(m)}
            classSlug={classSlug!}
            slidesUrl={slidesUrl}
            // A match is shown open, whatever was collapsed before the search.
            expanded={searching || !collapsed.has(m.id)}
            onToggle={() => {
              if (!searching) toggle(m.id);
            }}
            candidates={candidates}
            repositories={repositories}
            boundFormIds={formSet}
            quizzesVisible={quizzesVisible}
            tags={tags}
            coursework={coursework.forModule(m.id)}
            moveResult={m.id === moveTarget ? moveResult : undefined}
            canEdit={canEdit}
            dragProps={drag.rowProps(m.id)}
            dragHandleProps={drag.handleProps(m.id)}
            dragClassName={dragRowClass(m.id, drag.draggingId, drag.dropTarget)}
          />
        ))}

        {filtered.length === 0 && (
          <div className="rounded-2xl bg-panel ring-1 ring-line text-center py-12 text-gray-500">
            <div className="font-medium">
              {searching ? `Nothing matches '${query.trim()}'` : 'No modules yet'}
            </div>
            <div className="text-sm">
              {searching
                ? `Search looks at the titles of modules, assignments, ${
                    quizzesVisible ? 'pages, slides, quizzes and forms' : 'pages, slides and forms'
                  }.`
                : 'A module is a unit of your course. Add one, then add assignments, pages and slides to it.'}
            </div>
          </div>
        )}

        <RequireRole roles={['OWNER']}>
          <button
            type="button"
            onClick={() => setFormOpen(true)}
            className="flex w-full items-center gap-3 py-2 text-sm text-ink-3 hover:text-ink-1"
          >
            <span className="h-px flex-1 border-t border-dashed border-line" />
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              <IconPlus size={14} />
              Add module
            </span>
            <span className="h-px flex-1 border-t border-dashed border-line" />
          </button>
        </RequireRole>
      </div>{' '}
      <ModuleFormModal open={formOpen} module={null} onClose={() => setFormOpen(false)} />
    </div>
  );
};

export default ModulesIndex;

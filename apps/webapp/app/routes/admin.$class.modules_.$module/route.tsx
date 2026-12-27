import {
  useOrphanedRepositoryPrompt,
  type OrphanedRepository,
} from '~/components/features/assignments/useOrphanedRepositoryPrompt';
import { useEffect, useState } from 'react';
import { data, useFetcher, useNavigate, useParams } from 'react-router';
import { Popconfirm, Switch, Tooltip } from 'antd';
import {
  IconStack2,
  IconPencil,
  IconTrash,
  IconArrowUp,
  IconArrowDown,
  IconPlus,
} from '@tabler/icons-react';
import { Button, Panel, Pill } from '@classmoji/ui-components';

import { ClassmojiService } from '@classmoji/services';
import { BreadcrumbTrail } from '~/components';
import FolderTabs from '~/components/ui/FolderTabs';
import { useAskMojiViewing } from '~/components/features/ask-moji/viewing';
import AddContentItemModal from '~/components/features/modules/AddContentItemModal';
import { TYPE_META, describeItem, typeLabel } from '~/components/features/modules/moduleItemMeta';
import AssignmentsTable, {
  type AssignmentRowData,
} from '~/components/features/assignments/AssignmentsTable';
import AssignmentFormModal from '~/components/features/assignments/AssignmentFormModal';
import QuizFormDrawer from '~/components/features/quizzes/QuizFormDrawer';
import { requireClassroomAdmin } from '~/utils/routeAuth.server';
import { loadQuizzesVisible } from '~/utils/classroomProFlag.server';
import ModuleFormModal, { type ModuleFormModule } from '../admin.$class.modules/ModuleFormModal';
import { forStaffPage } from '../admin.$class.modules/quizRows.server';
import type { Route } from './+types/route';

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const { class: classSlug, module: moduleSlug } = params;

  const { classroom } = await requireClassroomAdmin(request, classSlug!, {
    resourceType: 'REPOSITORIES',
    action: 'view_modules',
  });

  const found = await ClassmojiService.module.findByClassroomSlugAndModuleSlug(
    classSlug!,
    moduleSlug!
  );
  if (!found) {
    throw data('Module not found', { status: 404 });
  }

  // The module with everything it owns, plus the pickers' candidate content
  // and every repository a REPO assignment may submit through.
  const [module, candidates, repositories, tags, quizzesVisible] = await Promise.all([
    ClassmojiService.module.listModuleContents(found.id, classroom.id),
    ClassmojiService.module.getCandidateContent(classroom.id),
    ClassmojiService.repository.findByClassroomId(classroom.id),
    ClassmojiService.organizationTag.findByClassroomId(classroom.id),
    loadQuizzesVisible(classroom.id),
  ]);
  if (!module) {
    throw data('Module not found', { status: 404 });
  }

  // Quiz/form ids bound anywhere in the classroom (each binds to one assignment).
  const bound = await ClassmojiService.assignment.listForClassroom(classroom.id);

  // A classroom without quizzes (not Pro, or switched off) shows no trace of
  // them: no quiz item or quiz assignment in the module, no quiz to pick.
  return {
    module: forStaffPage(module, quizzesVisible),
    candidates: quizzesVisible ? candidates : { ...candidates, quizzes: [] },
    quizzesVisible,
    // Team tags, for an instructor-assigned team assignment created here.
    tags: tags.map(t => ({ id: t.id, name: t.name })),
    repositories: repositories.map(r => ({
      id: r.id,
      title: r.title,
      slug: r.slug,
      type: r.type,
      is_published: r.is_published,
    })),
    boundFormIds: bound.map(a => a.form_id).filter(Boolean) as string[],
  };
};

const ModuleDetail = ({ loaderData }: Route.ComponentProps) => {
  const { module, candidates, repositories, boundFormIds, tags, quizzesVisible } = loaderData;
  const { class: classSlug } = useParams();
  const navigate = useNavigate();
  useAskMojiViewing({ kind: 'module', id: module.id, title: module.title });

  // Navigates away after delete; item ops revalidate in place.
  const deleteFetcher = useFetcher<{ success?: string; error?: string }>();
  const itemFetcher = useFetcher<{ success?: string; error?: string }>();
  const assignmentFetcher = useFetcher<{
    success?: string;
    error?: string;
    orphanedRepository?: OrphanedRepository | null;
  }>();
  useOrphanedRepositoryPrompt(
    assignmentFetcher.state === 'idle' ? assignmentFetcher.data : undefined,
    classSlug
  );

  const [editOpen, setEditOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [assignmentModalOpen, setAssignmentModalOpen] = useState(false);
  const [editingAssignment, setEditingAssignment] = useState<AssignmentRowData | null>(null);
  // "New quiz" and "Edit quiz" open in place too, like a repository's.
  const [creatingQuiz, setCreatingQuiz] = useState(false);
  const [editingQuizId, setEditingQuizId] = useState<string | null>(null);

  // Legacy REPOSITORY items are a pre-assignment pointer nobody renders now.
  const items = module.items.filter(i => i.item_type !== 'REPOSITORY');
  const busy = itemFetcher.state !== 'idle';

  // Return to the list once the module is deleted.
  useEffect(() => {
    if (deleteFetcher.state === 'idle' && deleteFetcher.data?.success) {
      navigate(`/admin/${classSlug}/modules`);
    }
  }, [deleteFetcher.state, deleteFetcher.data, classSlug, navigate]);

  const post = (action: string, payload: Record<string, unknown>) =>
    itemFetcher.submit(JSON.stringify(payload), {
      method: 'post',
      action: `/admin/${classSlug}/modules?/${action}`,
      encType: 'application/json',
    });

  const removeItem = (moduleItemId: string) => post('removeItem', { moduleItemId });

  const setPublished = (checked: boolean) =>
    post('setPublished', { id: module.id, isPublished: checked });

  // Move an item up/down by one and persist the full new order.
  const move = (index: number, dir: -1 | 1) => {
    const next = index + dir;
    if (next < 0 || next >= items.length) return;
    const ordered = items.map(i => i.id);
    [ordered[index], ordered[next]] = [ordered[next], ordered[index]];
    post('reorderItems', { moduleId: module.id, orderedItemIds: ordered });
  };

  const deleteModule = () =>
    deleteFetcher.submit(JSON.stringify({ id: module.id }), {
      method: 'post',
      action: `/admin/${classSlug}/modules?/delete`,
      encType: 'application/json',
    });

  const deleteAssignment = (a: AssignmentRowData) =>
    assignmentFetcher.submit(JSON.stringify({ id: a.id }), {
      method: 'post',
      action: `/admin/${classSlug}/assignments?/delete`,
      encType: 'application/json',
    });

  const editModule: ModuleFormModule = {
    id: module.id,
    title: module.title,
    description: module.description,
  };

  const moduleRef = {
    id: module.id,
    title: module.title,
    slug: module.slug,
    position: module.position,
  };
  const assignmentRows: AssignmentRowData[] = module.assignments.map(a => ({
    ...(a as unknown as AssignmentRowData),
    module: moduleRef,
  }));
  const tabItems = [
    {
      key: 'assignments',
      label: 'Assignments',
      extra: (
        <div className="flex gap-2">
          {/* A quiz and its assignment are made together, in the quiz form,
              with this module chosen. */}
          {quizzesVisible && (
            <Button
              variant="primary"
              onClick={() => setCreatingQuiz(true)}
              data-testid="module-new-quiz"
            >
              <IconPlus size={16} />
              New quiz
            </Button>
          )}
          <Button
            variant="primary"
            onClick={() => {
              setEditingAssignment(null);
              setAssignmentModalOpen(true);
            }}
          >
            <IconPlus size={16} />
            New assignment
          </Button>
        </div>
      ),
      children: (
        <AssignmentsTable
          assignments={assignmentRows}
          classSlug={classSlug!}
          showModuleColumn={false}
          onEdit={a => {
            // A quiz's assignment is edited in the quiz form, with the quiz.
            if (a.type === 'QUIZ') {
              if (a.quiz) setEditingQuizId(a.quiz.id);
              return;
            }
            setEditingAssignment(a);
            setAssignmentModalOpen(true);
          }}
          onDelete={deleteAssignment}
          busy={assignmentFetcher.state !== 'idle'}
          emptyText="No assignments in this module yet"
          quizzesVisible={quizzesVisible}
        />
      ),
    },
    {
      key: 'content',
      label: 'Content',
      extra: (
        <Button onClick={() => setAddOpen(true)}>
          <IconPlus size={16} />
          Add item
        </Button>
      ),
      children:
        items.length === 0 ? (
          <div className="text-center py-12 text-ink-3">
            <div className="font-medium">No content in this module</div>
            <div className="text-sm">
              Use “Add item” to place pages, slides or forms in reading order.
            </div>
          </div>
        ) : (
          <ul className="flex flex-col divide-y divide-line">
            {items.map((item, index) => {
              const meta = TYPE_META[item.item_type];
              const ItemIcon = meta.icon;
              const { label, published, note } = describeItem(item);
              return (
                <li key={item.id} className="flex items-center gap-3 py-2.5">
                  <div className="flex flex-col">
                    <button
                      type="button"
                      aria-label="Move up"
                      disabled={index === 0 || busy}
                      onClick={() => move(index, -1)}
                      className="text-ink-3 hover:text-ink-1 disabled:opacity-30 disabled:hover:text-ink-3"
                    >
                      <IconArrowUp size={15} />
                    </button>
                    <button
                      type="button"
                      aria-label="Move down"
                      disabled={index === items.length - 1 || busy}
                      onClick={() => move(index, 1)}
                      className="text-ink-3 hover:text-ink-1 disabled:opacity-30 disabled:hover:text-ink-3"
                    >
                      <IconArrowDown size={15} />
                    </button>
                  </div>

                  <ItemIcon size={18} className="text-ink-3 shrink-0" />
                  <span className="min-w-0 flex-1 truncate text-ink-1">{label}</span>

                  {note && (
                    <span className="shrink-0 text-xs text-ink-3 whitespace-nowrap">{note}</span>
                  )}
                  <Pill hue={meta.hue} className="shrink-0">
                    {typeLabel(item.item_type)}
                  </Pill>
                  <Pill hue={published ? 'mint' : 'honey'} className="shrink-0">
                    {published ? 'Published' : 'Draft'}
                  </Pill>

                  <Popconfirm
                    title="Remove from module"
                    description="This removes the item from this module. The item itself is kept."
                    okText="Remove"
                    cancelText="Cancel"
                    onConfirm={() => removeItem(item.id)}
                    styles={{ root: { maxWidth: 300 } }}
                    okButtonProps={{ danger: true, className: 'btn btn-sm btn-danger' }}
                    cancelButtonProps={{ className: 'btn btn-sm' }}
                  >
                    <Button variant="danger" className="btn-sm">
                      <IconTrash size={15} />
                      Remove
                    </Button>
                  </Popconfirm>
                </li>
              );
            })}
          </ul>
        ),
    },
  ];

  const ownsCoursework = module.assignments.length > 0;
  // A module that owns assignments this page does not list cannot be deleted,
  // and moving the ones it does list would not change that: Delete is not
  // offered at all.
  const canOfferDelete = !module.hasUnlistedAssignments;

  return (
    <div className="min-h-full relative">
      {/* Header */}
      <div className="flex items-center justify-between mt-2 mb-4 gap-3 flex-wrap">
        <BreadcrumbTrail
          className="!mt-0 !mb-0"
          onBack={() => navigate(`/admin/${classSlug}/modules`)}
          backLabel="Back to modules"
          icon={<IconStack2 size={18} className="text-ink-3" />}
          items={[
            { key: 'root', label: 'Modules', to: `/admin/${classSlug}/modules` },
            { key: 'current', label: module.title },
          ]}
        />

        <div className="flex items-center gap-4">
          <Tooltip title="When on, students see this module (published items only).">
            <label className="flex items-center gap-2 text-sm text-ink-2 cursor-pointer">
              <Switch
                size="small"
                checked={module.is_published}
                onChange={setPublished}
                loading={busy}
              />
              Visible to students
            </label>
          </Tooltip>
          <Button onClick={() => setEditOpen(true)}>
            <IconPencil size={16} />
            Edit
          </Button>
          {canOfferDelete && (
            <Popconfirm
              title="Delete module"
              description={
                ownsCoursework
                  ? 'Move or delete its assignments first; a module that still owns coursework cannot be deleted.'
                  : 'This deletes the module. Its content items (pages, slides, forms) are kept.'
              }
              okText="Delete"
              okButtonProps={{
                danger: true,
                disabled: ownsCoursework,
                className: 'btn btn-sm btn-danger',
              }}
              cancelButtonProps={{ className: 'btn btn-sm' }}
              cancelText="Cancel"
              onConfirm={deleteModule}
              styles={{ root: { maxWidth: 300 } }}
            >
              <Button variant="danger" className="btn-sm">
                <IconTrash size={16} />
                Delete
              </Button>
            </Popconfirm>
          )}
        </div>
      </div>

      {deleteFetcher.data?.error && (
        <div className="mb-4 text-sm text-rose-600 dark:text-rose-400">
          {deleteFetcher.data.error}
        </div>
      )}

      {module.description && (
        <Panel className="p-5 sm:p-6 mb-4 text-sm text-ink-2 whitespace-pre-wrap">
          {module.description}
        </Panel>
      )}

      <FolderTabs items={tabItems} defaultActiveKey="assignments" panelClassName="min-h-[300px]" />

      <ModuleFormModal open={editOpen} module={editModule} onClose={() => setEditOpen(false)} />

      <AssignmentFormModal
        open={assignmentModalOpen}
        onClose={() => setAssignmentModalOpen(false)}
        classSlug={classSlug!}
        moduleId={module.id}
        modules={[moduleRef]}
        repositories={repositories}
        forms={candidates.forms}
        pages={candidates.pages}
        slides={candidates.slides}
        boundFormIds={new Set(boundFormIds)}
        assignment={editingAssignment}
        tags={tags}
      />

      <AddContentItemModal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        classSlug={classSlug!}
        moduleId={module.id}
        items={items}
        candidates={candidates}
        quizzesVisible={quizzesVisible}
      />

      <QuizFormDrawer
        open={creatingQuiz || editingQuizId !== null}
        onClose={() => {
          setCreatingQuiz(false);
          setEditingQuizId(null);
        }}
        classSlug={classSlug!}
        quizId={editingQuizId}
        presetModuleId={creatingQuiz ? module.id : undefined}
      />
    </div>
  );
};

export default ModuleDetail;

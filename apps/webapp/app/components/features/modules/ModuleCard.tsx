import { useEffect, useState } from 'react';
import { useFetcher, useLocation, useNavigate } from 'react-router';
import { Pill } from '@classmoji/ui-components';
import { LIST_ROW_HOVER_CLASS, LIST_ROW_SHELL_CLASS } from '~/components/ui/lists/ListRow';
import {
  useOrphanedRepositoryPrompt,
  type OrphanedRepository,
} from '~/components/features/assignments/useOrphanedRepositoryPrompt';
import { App, Switch, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import {
  IconArrowDown,
  IconArrowUp,
  IconChevronDown,
  IconChevronRight,
  IconClipboardList,
  IconFileText,
  IconPencil,
  IconPlus,
  IconPresentation,
  IconSend,
  IconTrash,
  IconWorld,
  type Icon,
  IconFolder,
  IconHelpCircle,
  IconForms,
  IconUpload,
  IconGripVertical,
  IconLoader2,
} from '@tabler/icons-react';

import ModuleFormModal, {
  type ModuleFormModule,
} from '~/routes/admin.$class.modules/ModuleFormModal';
import AssignmentFormModal, {
  type AssignmentKind,
} from '~/components/features/assignments/AssignmentFormModal';
import { useGitWeb } from '~/hooks/useGitWeb';
import useStore from '~/store';
import { studentsWithoutGit } from '@classmoji/utils';
import {
  ASSIGNMENT_TYPE_META,
  assignmentTarget,
  assignmentTypeName,
  type AssignmentRowData,
} from '~/components/features/assignments/AssignmentsTable';
import Eyebrow from '~/components/ui/display/Eyebrow';
import IconMore from '~/components/ui/buttons/IconMore';
import { spendMenuKey } from '@classmoji/ui-components/menu-key';
import MenuDropdown from '~/components/ui/buttons/MenuDropdown';
import { DESTRUCTIVE_CONFIRM } from '~/components/ui/feedback/destructiveConfirm';
import TableActionButtons from '~/components/ui/buttons/TableActionButtons';
import RowActionButton from '~/components/ui/buttons/RowActionButton';
import AddContentItemModal from './AddContentItemModal';
import { mergeDragProps, type CourseworkCardDrag } from './useCourseworkDrag';
import { useRepositoryActions } from '~/components/features/repositories/useRepositoryActions';
import RepositoryFormDrawer from '~/components/features/repositories/RepositoryFormDrawer';
import QuizFormDrawer from '~/components/features/quizzes/QuizFormDrawer';
import { withNavFrom } from '~/utils/navFrom';
import { withPagesBackLink } from '~/utils/pagesBackLink';
import {
  TYPE_META,
  describeItem,
  typeLabel,
  type CandidateContent,
  type ContentItemType,
  type ModuleItemLike,
} from './moduleItemMeta';

/** A module as the Modules page loader hands it over: everything it owns. */
export interface ModuleCardData {
  id: string;
  title: string;
  slug: string | null;
  description: string | null;
  position: number;
  is_published: boolean;
  is_public: boolean;
  items: ModuleItemLike[];
  assignments: AssignmentRowData[];
  /**
   * True when the module owns assignments the page does not list
   * (`forStaffPage`), whether or not it lists others. It cannot be deleted,
   * and moving the listed ones would not change that, so it offers no Delete.
   */
  hasUnlistedAssignments?: boolean;
}

/** What a write from the card, or a drag into it, came back with. */
type WriteResult = {
  success?: string;
  error?: string;
  /** Set by the assignments delete when it left a published repository empty. */
  orphanedRepository?: OrphanedRepository | null;
};

interface ModuleCardProps {
  module: ModuleCardData;
  /**
   * A search on the page that matched some of this module's rows (not its
   * title): only those rows show. Absent when not searching, or when the
   * module's own title matched.
   */
  searchMatch?: { items: Set<string>; assignments: Set<string> } | null;
  index: number;
  classSlug: string;
  slidesUrl: string;
  expanded: boolean;
  onToggle: () => void;
  candidates: CandidateContent;
  /** Every repository in the classroom, for the REPO assignment picker. */
  repositories: Array<{ id: string; title: string; is_published: boolean }>;
  boundFormIds: Set<string>;
  /**
   * Whether the classroom shows quizzes (`loadQuizzesVisible`). Without it the
   * card offers no quiz assignment, quiz item or quiz link. Absent means hidden.
   */
  quizzesVisible?: boolean;
  /** Team tags in this classroom, for an instructor-assigned team assignment. */
  tags?: { id: string; name: string }[];
  /**
   * False for a viewer who may read the coursework but not change it (an
   * ASSISTANT). The card keeps the owner's layout and every link, and drops
   * every control that writes: drag handles, Edit, the row and module menus,
   * the publish switch and "Add item".
   */
  canEdit?: boolean;
  /** Drag-to-reorder wiring for the card itself; absent when searching. */
  dragProps?: Record<string, unknown>;
  dragHandleProps?: Record<string, unknown>;
  dragClassName?: string;
  /**
   * This card's slice of the page-level coursework drag: the rows it shows, in
   * the order they are being dragged into, and the handlers that move them
   * within this module or into another one.
   */
  coursework: CourseworkCardDrag;
  /**
   * How the page's last coursework drag went, once it is back; absent unless
   * this card is the module it landed in.
   */
  moveResult?: WriteResult;
}

/**
 * The grip that arms a drag. Dragging is armed from here rather than from the
 * whole row, so the links, menus and switches inside a row keep working.
 * `handleProps` is absent while the list cannot be reordered (during a search).
 */
const DragHandle = ({
  props,
  label,
  // Which hover reveals it: a row inside a card, or the card itself. Written
  // out in full because Tailwind only generates class names it can see.
  reveal = 'group-hover/row:opacity-100',
}: {
  props?: Record<string, unknown>;
  label: string;
  reveal?: 'group-hover/row:opacity-100' | 'group-hover/card:opacity-100';
}) => (
  <span
    {...props}
    role="presentation"
    title={props ? label : undefined}
    className={`shrink-0 text-ink-ghost transition-opacity opacity-0 ${
      props ? `cursor-grab active:cursor-grabbing ${reveal}` : ''
    }`}
  >
    <IconGripVertical size={16} />
  </span>
);

/** A small heading that splits the card's rows into Assignments and Content. */
const GroupHeading = ({ children }: { children: string }) => (
  <Eyebrow as="li" className="pt-5 pb-1.5 first:pt-3">
    {children}
  </Eyebrow>
);

/**
 * Every item in a module renders through this one row, whatever its kind:
 * icon, "Kind: title" (kind in bold), an optional muted note (the target an
 * assignment submits through), status pill, Edit, and a menu holding the rest.
 * Clicking the label area opens the item (`onOpen`).
 */
const ItemRow = ({
  icon: RowIcon,
  title,
  note,
  kind,
  published,
  onOpen,
  onEdit,
  action,
  busyLabel,
  menuItems,
  onMenuClick,
  canEdit,
  dragProps,
  dragHandleProps,
  dragClassName = '',
}: {
  icon: Icon;
  title: string;
  note?: string | null;
  kind: string;
  published: boolean;
  onOpen: () => void;
  onEdit: () => void;
  /** An extra action beside Edit (a REPO assignment's Sync/Publish), styled
   * and ordered like TableActionButtons' own children (after Edit, before
   * the overflow menu). */
  action?: { label: string; icon: Icon; onClick: () => void };
  /** Set while that action's background work runs; it replaces the action. */
  busyLabel?: string;
  menuItems: MenuProps['items'];
  onMenuClick: (key: string) => void;
  /** False for a read-only viewer (an assistant): the row opens, nothing else. */
  canEdit: boolean;
  dragProps?: Record<string, unknown>;
  dragHandleProps?: Record<string, unknown>;
  dragClassName?: string;
}) => (
  <li
    {...dragProps}
    className={`group/row flex items-center gap-2 ${LIST_ROW_SHELL_CLASS} ${LIST_ROW_HOVER_CLASS} ${dragClassName}`}
  >
    {canEdit && <DragHandle props={dragHandleProps} label={`Drag to reorder: ${title}`} />}
    {/* A real button, so the row opens from the keyboard too. It spans the
        label area; the pill, Edit and the menu sit beside it. */}
    <button
      type="button"
      onClick={onOpen}
      className="flex min-w-0 flex-1 items-center gap-3 text-left cursor-pointer"
    >
      <RowIcon size={18} className="text-ink-3 shrink-0" />
      <span className="min-w-0 flex-1 truncate text-ink-1">
        <span className="font-semibold mr-2">{kind}:</span>
        {title}
        {note && <span className="ml-2 text-xs text-ink-3">{note}</span>}
      </span>
    </button>
    <Pill hue={published ? 'mint' : 'honey'} className="shrink-0 mr-2">
      {published ? 'Published' : 'Draft'}
    </Pill>
    {canEdit && (
      <TableActionButtons onEdit={onEdit}>
        {busyLabel ? (
          <span className="inline-flex items-center gap-1.5 text-sm text-ink-3 whitespace-nowrap">
            <IconLoader2 size={14} className="animate-spin" />
            {busyLabel}
          </span>
        ) : (
          action && (
            <RowActionButton icon={action.icon} label={action.label} onClick={action.onClick} />
          )
        )}
        <MenuDropdown
          trigger={['click']}
          placement="bottomRight"
          menu={{
            items: menuItems,
            onClick: spendMenuKey(({ key, domEvent }) => {
              domEvent.stopPropagation();
              onMenuClick(String(key));
            }),
          }}
        >
          <IconMore label={`Actions: ${title}`} />
        </MenuDropdown>
      </TableActionButtons>
    )}
  </li>
);

/**
 * One module, as an expandable card that shows and manages everything it
 * holds: its content (pages, slides) and its assignments, each submitting
 * through a repository, a quiz or a form. One "Add item" row asks which kind
 * to add. Repositories themselves are managed on the Repositories page.
 */
const ModuleCard = ({
  module,
  searchMatch = null,
  index,
  classSlug,
  slidesUrl,
  expanded,
  onToggle,
  candidates,
  repositories,
  boundFormIds,
  quizzesVisible = false,
  tags = [],
  coursework,
  moveResult,
  canEdit = true,
  dragProps,
  dragHandleProps,
  dragClassName = '',
}: ModuleCardProps) => {
  const navigate = useNavigate();
  const web = useGitWeb();
  const terms = web.terms;
  // No repositories where students need no git account.
  const noRepos = useStore(state => studentsWithoutGit(state.classroom));
  // Every link below stays inside the section the viewer is already in, so an
  // assistant is never sent to an /admin route their loader would refuse.
  const rolePrefix = useLocation().pathname.split('/')[1] || 'admin';
  // Publish acts on the repository a REPO assignment submits through, via the
  // repositories route's action — the same one the Repositories page posts to,
  // so the two surfaces cannot drift.
  const {
    confirmPublishAssignment,
    pending,
    editRepository,
    editingRepositoryTitle,
    closeRepositoryForm,
  } = useRepositoryActions(`/${rolePrefix}/${classSlug}/repos`);
  const { modal } = App.useApp();
  const moduleFetcher = useFetcher<WriteResult>();
  const assignmentFetcher = useFetcher<WriteResult>();

  const [editOpen, setEditOpen] = useState(false);
  const [contentOpen, setContentOpen] = useState(false);
  const [contentType, setContentType] = useState<ContentItemType>('PAGE');
  const [assignmentOpen, setAssignmentOpen] = useState(false);
  const [editingAssignment, setEditingAssignment] = useState<AssignmentRowData | null>(null);
  const [presetKind, setPresetKind] = useState<AssignmentKind | undefined>();
  const [error, setError] = useState<string | null>(null);
  // "New quiz" and "Edit quiz" open in place too, like a repository's.
  const [editingQuizId, setEditingQuizId] = useState<string | null>(null);
  const [creatingQuiz, setCreatingQuiz] = useState(false);

  const busy = moduleFetcher.state !== 'idle';
  // The rows as the page is showing them: its order, including a drag that has
  // not come back from the server yet. Legacy REPOSITORY items are filtered out
  // there, since they are a pre-assignment pointer nobody renders now.
  const contentItems = coursework.content.items as ModuleItemLike[];
  const assignments = coursework.assignments.items as AssignmentRowData[];
  // A search that matched rows rather than the module's title shows only those
  // rows (moduleSearch.ts). Indexes below stay those of the full lists.
  const shownContent = searchMatch
    ? contentItems.filter(i => searchMatch.items.has(i.id))
    : contentItems;
  const shownAssignments = searchMatch
    ? assignments.filter(a => searchMatch.assignments.has(a.id))
    : assignments;
  const ownsCoursework = assignments.length > 0;
  // While searching, the count is of the rows shown, as on the student card.
  const itemCount = shownAssignments.length + shownContent.length;

  // The line shows the latest write to come back, whichever fetcher sent it —
  // the card's own two, or the page's drag into this card: an error stays up
  // until a later write succeeds. Each result is watched on its own, so an
  // older one never overrides a newer one.
  const moduleResult = moduleFetcher.state === 'idle' ? moduleFetcher.data : undefined;
  const assignmentResult = assignmentFetcher.state === 'idle' ? assignmentFetcher.data : undefined;
  useEffect(() => {
    if (moduleResult) setError(moduleResult.error ?? null);
  }, [moduleResult]);
  useEffect(() => {
    if (assignmentResult) setError(assignmentResult.error ?? null);
  }, [assignmentResult]);
  useOrphanedRepositoryPrompt(assignmentResult, classSlug);
  useEffect(() => {
    if (moveResult) setError(moveResult.error ?? null);
  }, [moveResult]);

  const post = (action: string, payload: Record<string, unknown>) =>
    moduleFetcher.submit(JSON.stringify(payload), {
      method: 'post',
      action: `/admin/${classSlug}/modules?/${action}`,
      encType: 'application/json',
    });

  // Move a page/slide up or down among the ordered content items.
  const move = (itemIndex: number, dir: -1 | 1) => {
    const next = itemIndex + dir;
    if (next < 0 || next >= contentItems.length) return;
    const ordered = contentItems.map(i => i.id);
    [ordered[itemIndex], ordered[next]] = [ordered[next], ordered[itemIndex]];
    post('reorderItems', { moduleId: module.id, orderedItemIds: ordered });
  };

  const removeAssignment = (a: AssignmentRowData) =>
    modal.confirm({
      title: 'Delete assignment',
      content: `This deletes the assignment along with its submissions and grades.${
        a.type === 'SUBMISSION' ? '' : ' The repository or form it points at is kept.'
      }`,
      okText: 'Delete',
      ...DESTRUCTIVE_CONFIRM,
      cancelText: 'Cancel',
      onOk: () =>
        assignmentFetcher.submit(JSON.stringify({ id: a.id }), {
          method: 'post',
          action: `/admin/${classSlug}/assignments?/delete`,
          encType: 'application/json',
        }),
    });

  const removeContentItem = (moduleItemId: string) =>
    modal.confirm({
      title: 'Remove from module',
      content: 'This removes the item from this module. The item itself is kept.',
      okText: 'Remove',
      ...DESTRUCTIVE_CONFIRM,
      cancelText: 'Cancel',
      onOk: () => post('removeItem', { moduleItemId }),
    });

  const openAssignmentModal = (
    kind: AssignmentKind | undefined,
    editing: AssignmentRowData | null = null
  ) => {
    setEditingAssignment(editing);
    setPresetKind(kind);
    setAssignmentOpen(true);
  };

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

  const confirmDelete = () =>
    modal.confirm({
      title: 'Delete module',
      content: `This deletes the module. Its content items (${
        quizzesVisible ? 'pages, quizzes, slides, forms' : 'pages, slides, forms'
      }) are kept.`,
      okText: 'Delete',
      ...DESTRUCTIVE_CONFIRM,
      cancelText: 'Cancel',
      onOk: () => post('delete', { id: module.id }),
    });

  // A module that owns assignments cannot be deleted. When all of them are
  // listed the entry stays, disabled, saying to move them; when it owns some
  // the page does not list (`hasUnlistedAssignments`), moving the listed ones
  // would never unblock it, so there is no entry.
  const offerDelete = !module.hasUnlistedAssignments;
  const menuItems: MenuProps['items'] = [
    { key: 'edit', label: 'Edit title & description', icon: <IconPencil size={15} /> },
    ...(offerDelete
      ? [
          { type: 'divider' as const },
          {
            key: 'delete',
            label: ownsCoursework ? 'Delete (move its assignments first)' : 'Delete module',
            icon: <IconTrash size={15} />,
            danger: true,
            disabled: ownsCoursework,
          },
        ]
      : []),
  ];

  const onMenuClick: MenuProps['onClick'] = ({ key, domEvent }) => {
    domEvent.stopPropagation();
    if (key === 'edit') setEditOpen(true);
    if (key === 'delete') confirmDelete();
  };

  // "Add item" asks which kind. A repository or form assignment is set up in
  // its own modal; a quiz opens the quiz form with this module chosen (a quiz
  // and its assignment are one thing); a page or slide deck is placed in the
  // module's reading order.
  // The first group is named for what it adds: every entry in it creates an
  // assignment, and "Repository" alone read as something else (an instructor
  // looking for "Assignment" did not find it).
  const addItemMenu: MenuProps['items'] = [
    {
      type: 'group',
      label: 'Assignment',
      children: [
        ...(noRepos
          ? []
          : [
              {
                key: 'ASSIGNMENT_REPO',
                icon: <IconFolder size={15} />,
                label: terms.Repo,
              },
            ]),
        ...(quizzesVisible
          ? [
              {
                key: 'QUIZ',
                icon: <IconHelpCircle size={15} />,
                label: 'Quiz',
              },
            ]
          : []),
        { key: 'ASSIGNMENT_FORM', icon: <IconForms size={15} />, label: 'Form' },
        // Text and/or files handed in to Classmoji: no git, so in every classroom.
        { key: 'ASSIGNMENT_SUBMISSION', icon: <IconUpload size={15} />, label: 'File upload' },
      ],
    },
    {
      type: 'group' as const,
      label: 'Content',
      children: [
        { key: 'PAGE', icon: <IconFileText size={15} />, label: 'Page' },
        { key: 'SLIDE', icon: <IconPresentation size={15} />, label: 'Slides' },
      ],
    },
  ];
  const onAddItem: MenuProps['onClick'] = ({ key }) => {
    if (key === 'ASSIGNMENT_REPO') openAssignmentModal('REPO');
    else if (key === 'QUIZ') setCreatingQuiz(true);
    else if (key === 'ASSIGNMENT_FORM') openAssignmentModal('FORM');
    else if (key === 'ASSIGNMENT_SUBMISSION') openAssignmentModal('SUBMISSION');
    else {
      setContentType(key as ContentItemType);
      setContentOpen(true);
    }
  };

  const removeItem = {
    key: 'remove',
    label: 'Remove from module',
    danger: true,
    icon: <IconTrash size={15} />,
  };
  // What the assignment submits through, unless that is just its own title
  // again (a quiz assignment usually carries the quiz's name); then the kind.
  // The form's page in the forms app (builder + responses); the section's
  // splat route hands off to it. Falls back to the Forms list for a form with
  // no slug.
  const formHref = (a: AssignmentRowData) =>
    `/${rolePrefix}/${classSlug}/forms${a.form?.slug ? `/${encodeURIComponent(a.form.slug)}` : ''}`;

  // Clicking an assignment row shows its submissions: the assignment page
  // (one roster with submission state and grades), the quiz's attempts, or
  // the form's responses.
  const openAssignment = (a: AssignmentRowData) => {
    // A read-only viewer has no editor to open and no Forms section to reach,
    // so every kind resolves to the assignment page — which is the one they
    // came for: the roster with each submission's state and grade.
    if (!canEdit) {
      navigate(withNavFrom(`/${rolePrefix}/${classSlug}/assignments/${a.id}`, 'modules'));
      return;
    }
    if ((a.type === 'REPO' && a.repository) || a.type === 'SUBMISSION') {
      navigate(withNavFrom(`/${rolePrefix}/${classSlug}/assignments/${a.id}`, 'modules'));
    } else if (a.type === 'QUIZ' && a.quiz && quizzesVisible) {
      navigate(withNavFrom(`/${rolePrefix}/${classSlug}/quizzes/${a.quiz.id}`, 'modules'));
    } else if (a.type === 'FORM') {
      navigate(withPagesBackLink(formHref(a), 'Modules', `/${rolePrefix}/${classSlug}/modules`));
    } else {
      openAssignmentModal(undefined, a);
    }
  };

  // "Edit" edits the assignment: its weight, deadlines, release and what it
  // submits through. Editing the thing it submits through (the repository
  // form, the form builder) is the ⋯ menu's job. A quiz's assignment is
  // edited in the quiz form, with the quiz.
  const editAssignment = (a: AssignmentRowData) => {
    if (a.type === 'QUIZ') {
      if (a.quiz && quizzesVisible) setEditingQuizId(a.quiz.id);
      return;
    }
    openAssignmentModal(undefined, a);
  };

  // Whether the ⋯ menu has an "Edit repository / quiz / form" item: a
  // repository and a quiz open in place (below); a form still leaves for its
  // own page, so only that one still needs a real href.
  const hasEditTarget = (a: AssignmentRowData): boolean =>
    (a.type === 'REPO' && Boolean(a.repository?.title)) ||
    (a.type === 'QUIZ' && Boolean(a.quiz) && quizzesVisible) ||
    a.type === 'FORM';
  const editTargetLabel = (a: AssignmentRowData) =>
    a.type === 'REPO' ? `Edit ${terms.repo}` : a.type === 'QUIZ' ? 'Edit quiz' : 'Edit form';

  const assignmentNote = (a: AssignmentRowData) => {
    const target = assignmentTarget(a);
    const weight = `${a.weight}%${a.is_extra_credit ? ' extra credit' : ''}`;
    // A REPO assignment names its repo and how students submit through it —
    // unless the repo carries the assignment's own name, which is the push-mode
    // default and would just say it twice.
    if (a.type === 'REPO' && target) {
      const mode = a.submission_mode === 'REPO' ? 'push' : web.terms.issue;
      return target === a.title ? `${mode} · ${weight}` : `${target} · ${mode} · ${weight}`;
    }
    const base =
      target && target !== a.title
        ? target
        : ASSIGNMENT_TYPE_META[a.type]
          ? assignmentTypeName(a.type)
          : null;
    return base ? `${base} · ${weight}` : weight;
  };
  const deleteAssignmentItem = {
    key: 'remove',
    label: 'Delete assignment',
    danger: true,
    icon: <IconTrash size={15} />,
  };

  return (
    <div
      {...mergeDragProps(dragProps, coursework.cardProps)}
      className={`group/card rounded-2xl bg-panel ring-1 transition-shadow ${
        coursework.isDropTarget ? 'ring-2 ring-sky-500' : 'ring-line'
      } ${dragClassName}`}
      data-testid={`module-card-${module.slug ?? module.id}`}
    >
      {/* Header row: number, title, count, visibility, menu */}
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={e => {
          // Only keys on the header itself: its switch, drag handle and menu
          // (portaled, but in this React tree) bubble their keys here too.
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle();
          }
        }}
        className="flex items-center gap-2 px-4 sm:px-5 py-3.5 cursor-pointer select-none"
      >
        {canEdit && (
          <DragHandle
            props={dragHandleProps}
            label={`Drag to reorder: ${module.title}`}
            reveal="group-hover/card:opacity-100"
          />
        )}
        <span className="text-ink-3">
          {expanded ? <IconChevronDown size={18} /> : <IconChevronRight size={18} />}
        </span>
        <span className="w-6 text-right tabular-nums text-ink-3 font-semibold">{index + 1}</span>
        <span className="mx-1 h-5 border-l border-line" />
        <span className="min-w-0 flex-1 truncate font-semibold text-ink-1">{module.title}</span>
        <span className="hidden sm:inline text-xs text-ink-3 whitespace-nowrap">
          {itemCount} item{itemCount === 1 ? '' : 's'}
        </span>
        {module.is_public && module.is_published && (
          <Tooltip title="Shown on the course website">
            <IconWorld size={16} className="text-sky-500 shrink-0" />
          </Tooltip>
        )}
        {canEdit ? (
          <Tooltip title="When on, students see this module (published items only).">
            <div
              role="presentation"
              className="flex items-center gap-2 text-xs text-ink-2 cursor-pointer whitespace-nowrap"
              onClick={e => e.stopPropagation()}
            >
              <Switch
                size="small"
                checked={module.is_published}
                loading={busy}
                onChange={checked => post('setPublished', { id: module.id, isPublished: checked })}
              />
              Visible to students
            </div>
          </Tooltip>
        ) : (
          // Read-only: the state still matters to an assistant (a draft module
          // is one students cannot see yet), so it reads as a tag, not a switch.
          !module.is_published && (
            <Pill hue="honey" className="shrink-0">
              Hidden
            </Pill>
          )
        )}
        {canEdit && (
          <MenuDropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{ items: menuItems, onClick: spendMenuKey(onMenuClick) }}
          >
            <IconMore label={`Module actions: ${module.title}`} />
          </MenuDropdown>
        )}
      </div>

      {/* Under the header, so a collapsed card shows it too: a refused delete
          is posted from the header's menu. */}
      {error && (
        <div role="alert" className="px-4 sm:px-5 pb-3 text-sm text-rose-600 dark:text-rose-400">
          {error}
        </div>
      )}

      {expanded && (
        <div className="border-t border-line px-4 sm:px-5 pb-3">
          {module.description && (
            <p className="mt-3 mb-1 text-sm text-ink-2 whitespace-pre-wrap">{module.description}</p>
          )}

          <ul className="flex flex-col">
            {shownContent.length > 0 && <GroupHeading>Content</GroupHeading>}
            {shownContent.map(item => {
              const itemIndex = contentItems.indexOf(item);
              const meta = TYPE_META[item.item_type];
              const { label, published } = describeItem(item);
              const edit = () => {
                if (item.item_type === 'PAGE' && item.page) {
                  // `moduleId` lets the page's breadcrumb say "Modules /
                  // {this module}" instead of falling back to generic
                  // "Pages" — same treatment as StudentModuleCard's own
                  // page rows.
                  navigate(
                    `/${rolePrefix}/${classSlug}/pages/${item.page.id}?moduleId=${encodeURIComponent(module.id)}`
                  );
                } else if (item.item_type === 'SLIDE' && item.slide) {
                  window.open(`${slidesUrl}/${item.slide.id}`, '_blank');
                } else if (item.item_type === 'QUIZ' && quizzesVisible) {
                  navigate(`/${rolePrefix}/${classSlug}/quizzes`);
                } else if (item.item_type === 'FORM' && canEdit) {
                  // Forms live in the owner's and teacher's sections only;
                  // there is nowhere to send a read-only viewer, so the row
                  // simply does not open.
                  navigate(`/${rolePrefix}/${classSlug}/forms`);
                }
              };
              return (
                <ItemRow
                  key={`item-${item.id}`}
                  canEdit={canEdit}
                  icon={meta.icon}
                  title={label}
                  kind={typeLabel(item.item_type)}
                  published={published}
                  onOpen={edit}
                  onEdit={edit}
                  menuItems={[
                    {
                      key: 'up',
                      label: 'Move up',
                      icon: <IconArrowUp size={15} />,
                      // A neighbour may be hidden by the search: no moves until it clears.
                      disabled: itemIndex === 0 || busy || !!searchMatch,
                    },
                    {
                      key: 'down',
                      label: 'Move down',
                      icon: <IconArrowDown size={15} />,
                      disabled: itemIndex === contentItems.length - 1 || busy || !!searchMatch,
                    },
                    { type: 'divider' as const },
                    removeItem,
                  ]}
                  onMenuClick={key => {
                    if (key === 'up') move(itemIndex, -1);
                    if (key === 'down') move(itemIndex, 1);
                    if (key === 'remove') removeContentItem(item.id);
                  }}
                  dragProps={coursework.content.rowProps(item.id)}
                  dragHandleProps={coursework.content.handleProps(item.id)}
                  dragClassName={coursework.content.rowClassName(item.id)}
                />
              );
            })}
            {shownAssignments.length > 0 && <GroupHeading>Assignments</GroupHeading>}
            {shownAssignments.map(a => {
              // Publish is a property of the repository the assignment submits
              // through, so only REPO assignments with one can offer it. Its
              // published state comes from the classroom's repository list.
              // Publishing opens the assignment to students; the action
              // provisions its repository first when that has not happened yet.
              const repoId = a.type === 'REPO' ? a.repository?.id : undefined;
              const needsRepo = repoId
                ? !(repositories.find(r => r.id === repoId)?.is_published ?? false)
                : false;
              // The resolved instructions page (the pin, else the first
              // linked page) sorts first already — `pages` carries the full
              // page row here, unlike the flat Assignments list's. Named in
              // the Publish confirm only when it's still a draft.
              const instructionsPage = a.type === 'REPO' ? a.pages?.[0]?.page : undefined;
              const instructionsPageDraft =
                instructionsPage?.is_draft && instructionsPage.title
                  ? { title: instructionsPage.title }
                  : undefined;
              return (
                <ItemRow
                  key={`assignment-${a.id}`}
                  canEdit={canEdit}
                  icon={ASSIGNMENT_TYPE_META[a.type]?.icon ?? IconClipboardList}
                  title={a.title}
                  note={assignmentNote(a)}
                  kind="Assignment"
                  published={a.is_published}
                  onOpen={() => openAssignment(a)}
                  onEdit={() => editAssignment(a)}
                  busyLabel={
                    // Publishing queues background work, so the row keeps
                    // saying so until that work reports back.
                    pending && (pending.id === a.id || pending.id === repoId)
                      ? pending.label
                      : undefined
                  }
                  action={
                    // Something outstanding — the assignment is a draft, or its
                    // repositories do not exist — offers Publish. Once both are
                    // done there is nothing left at the assignment level; Sync
                    // (pushing updated repo content) lives only on the
                    // Repositories page, where it actually operates — the
                    // repository, not the assignment, is what it acts on.
                    !a.is_published || needsRepo
                      ? {
                          label: a.is_published
                            ? `Create ${web.isGitLab ? 'projects' : 'repos'}`
                            : 'Publish',
                          icon: IconSend,
                          onClick: () =>
                            confirmPublishAssignment(a.id, {
                              needsRepo,
                              assignmentPublished: a.is_published,
                              kind: a.type,
                              opensAt: a.release_at,
                              instructionsPageDraft,
                            }),
                        }
                      : undefined
                  }
                  menuItems={[
                    ...(hasEditTarget(a)
                      ? [
                          {
                            key: 'edit-target',
                            label: editTargetLabel(a),
                            icon: <IconPencil size={15} />,
                          },
                          ...(a.type === 'QUIZ' ? [] : [{ type: 'divider' as const }]),
                        ]
                      : []),
                    // A quiz's assignment goes with the quiz (delete the quiz,
                    // or move it to another module in the quiz form).
                    ...(a.type === 'QUIZ' ? [] : [deleteAssignmentItem]),
                  ]}
                  onMenuClick={key => {
                    if (key === 'edit-target') {
                      // A repository or quiz opens in place, in the drawer
                      // below; a form still leaves for its own app/page.
                      if (a.type === 'REPO' && a.repository) {
                        editRepository(a.repository);
                      } else if (a.type === 'QUIZ' && a.quiz && quizzesVisible) {
                        setEditingQuizId(a.quiz.id);
                      } else if (a.type === 'FORM') {
                        navigate(formHref(a));
                      }
                    }
                    if (key === 'remove') removeAssignment(a);
                  }}
                  dragProps={coursework.assignments.rowProps(a.id)}
                  dragHandleProps={coursework.assignments.handleProps(a.id)}
                  dragClassName={coursework.assignments.rowClassName(a.id)}
                />
              );
            })}
          </ul>

          {canEdit && (
            <MenuDropdown
              trigger={['click']}
              placement="bottom"
              menu={{ items: addItemMenu, onClick: spendMenuKey(onAddItem) }}
            >
              <button
                type="button"
                className="flex w-full items-center gap-3 py-2 text-sm text-ink-3 hover:text-ink-1"
              >
                <span className="h-px flex-1 border-t border-dashed border-line" />
                <span className="inline-flex items-center gap-1 whitespace-nowrap">
                  <IconPlus size={14} />
                  Add item
                </span>
                <span className="h-px flex-1 border-t border-dashed border-line" />
              </button>
            </MenuDropdown>
          )}
        </div>
      )}

      <ModuleFormModal open={editOpen} module={editModule} onClose={() => setEditOpen(false)} />

      <RepositoryFormDrawer
        open={editingRepositoryTitle !== null}
        onClose={closeRepositoryForm}
        classSlug={classSlug}
        repositoryTitle={editingRepositoryTitle}
      />

      <QuizFormDrawer
        open={creatingQuiz || editingQuizId !== null}
        onClose={() => {
          setCreatingQuiz(false);
          setEditingQuizId(null);
        }}
        classSlug={classSlug}
        quizId={editingQuizId}
        presetModuleId={creatingQuiz ? module.id : undefined}
      />

      <AssignmentFormModal
        open={assignmentOpen}
        onClose={() => setAssignmentOpen(false)}
        classSlug={classSlug}
        moduleId={module.id}
        modules={[moduleRef]}
        repositories={repositories}
        forms={candidates.forms}
        pages={candidates.pages}
        slides={candidates.slides}
        boundFormIds={boundFormIds}
        assignment={editingAssignment}
        presetKind={presetKind}
        tags={tags}
      />

      <AddContentItemModal
        open={contentOpen}
        onClose={() => setContentOpen(false)}
        classSlug={classSlug}
        moduleId={module.id}
        items={contentItems}
        candidates={candidates}
        presetType={contentType}
        quizzesVisible={quizzesVisible}
      />
    </div>
  );
};

export default ModuleCard;

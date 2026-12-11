import getPrisma from '@classmoji/database';
import { openToStudents, scheduledForStudents, titleToIdentifier } from '@classmoji/utils';
import { uniqueViolationTarget } from './uniqueViolation.ts';
import { isScopedId, isScopedIdList } from './scopedId.ts';
import { LINKED_RESOURCE_ORDER_BY } from './resourceLinkOrder.ts';
import { ModuleItemType, type Prisma } from '@classmoji/database/client';
import {
  NO_SERVICE_AUDIT,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';
import { reorderAuditData } from './orderAudit.ts';

interface ModuleWriteInput {
  title: string;
  description?: string | null;
}

/**
 * The item types a module's ordered content list still carries. Assignments
 * belong to a module through `Assignment.module_id`, not through an item row;
 * a repository is storage a REPO assignment points at and is not a module
 * member at all. See the legacy block below.
 */
export type ContentItemType = Exclude<ModuleItemType, 'REPOSITORY'>;

/**
 * Compile-time exhaustiveness guard for the switches over ModuleItemType below.
 * Adding a value to the enum without teaching every switch about it becomes a
 * type error here; if one is ever reached at runtime it throws rather than
 * silently rendering the item as "not published" / "not in this classroom".
 */
const unhandledItemType = (type: never): never => {
  throw new Error(`Unhandled ModuleItemType: ${String(type)}`);
};

/** ModuleItemType → the nullable target column it populates on ModuleItem. */
const ITEM_TYPE_COLUMN: Record<
  ModuleItemType,
  'page_id' | 'repository_id' | 'quiz_id' | 'slide_id' | 'form_id'
> = {
  PAGE: 'page_id',
  REPOSITORY: 'repository_id',
  QUIZ: 'quiz_id',
  SLIDE: 'slide_id',
  FORM: 'form_id',
};

// Items carry their full target. Legacy REPOSITORY rows still resolve their
// repository (with publish state) so the visibility predicates keep working;
// the UI no longer renders them.
const ITEM_INCLUDE = {
  page: true,
  slide: true,
  quiz: true,
  form: true,
  repository: true,
} satisfies Prisma.ModuleItemInclude;

// A module's own coursework: its assignments of every kind, each with its
// target resolved (the repository a REPO assignment submits through, the
// quiz, or the form) and the pages / slide decks attached to it.
const ASSIGNMENT_INCLUDE = {
  repository: { select: { id: true, title: true, slug: true, type: true, is_published: true } },
  // The quiz's name only: its publish state, due and close dates are the
  // assignment's own columns.
  quiz: { select: { id: true, name: true } },
  form: { select: { id: true, title: true, slug: true, status: true } },
  // A page the form pinned as the assignment's instructions page (see
  // assignment.service's pinInstructionsPage) sorts first at order -1;
  // everything else sits at the column default 0 and ties break on creation
  // order, as the dashboard and Assignments page list them. A final `id`
  // tiebreak makes the query itself deterministic (several pages linked in
  // one save share the same `created_at`, since `createMany` writes them in
  // a single statement) — it carries no meaning of its own, it only keeps
  // repeat reads from reordering an unpinned tie.
  pages: {
    include: { page: true },
    orderBy: LINKED_RESOURCE_ORDER_BY,
  },
  slides: {
    include: { slide: true },
    orderBy: LINKED_RESOURCE_ORDER_BY,
  },
  _count: { select: { git_repo_assignments: true } },
} satisfies Prisma.AssignmentInclude;

// A module's assignments in the order the Modules screen arranges them by
// hand, with the old deadline sort kept as the tie-break for rows that have
// never been dragged (they all sit at the position the migration gave them).
const ASSIGNMENT_ORDER = [
  { position: 'asc' },
  { student_deadline: { sort: 'asc', nulls: 'last' } },
  { title: 'asc' },
] satisfies Prisma.AssignmentOrderByWithRelationInput[];

const DETAIL_INCLUDE = {
  items: { orderBy: { position: 'asc' }, include: ITEM_INCLUDE },
  assignments: {
    include: ASSIGNMENT_INCLUDE,
    orderBy: ASSIGNMENT_ORDER,
  },
} satisfies Prisma.ModuleInclude;

type ModuleItemWithTargets = Prisma.ModuleItemGetPayload<{ include: typeof ITEM_INCLUDE }>;

/**
 * The minimum an item must carry for a visibility decision. Stated structurally
 * rather than as `ModuleItemWithTargets` so callers that select only the flags —
 * the public course site, which must not pull a repository's assignments and
 * attached resources into an anonymous request — can use the same predicates.
 * A fully-included ModuleItem satisfies it.
 */
export type ModuleItemVisibility = {
  item_type: ModuleItemType;
  page?: { is_draft: boolean; is_public: boolean } | null;
  slide?: { is_draft: boolean; is_public: boolean } | null;
  repository?: { is_published: boolean } | null;
  quiz?: { status: string } | null;
  form?: { status: string; access: string } | null;
};

/**
 * Whether a module item should be visible to students, based on the publish
 * state of its underlying target (the single source of truth for item
 * visibility, mirrored by the plan's visibility rules).
 */
export const isItemPublished = (item: ModuleItemVisibility): boolean => {
  switch (item.item_type) {
    case 'PAGE':
      return !!item.page && !item.page.is_draft;
    case 'SLIDE':
      return !!item.slide && !item.slide.is_draft;
    case 'REPOSITORY':
      return !!item.repository && item.repository.is_published;
    case 'QUIZ':
      return !!item.quiz && item.quiz.status !== 'DRAFT';
    // A CLOSED form stays visible on purpose: students should still see the
    // thing they were asked to fill in, reading honestly as "Closed". Only a
    // DRAFT — never published, no revision to render — is hidden.
    case 'FORM':
      return !!item.form && item.form.status !== 'DRAFT';
    default:
      return unhandledItemType(item.item_type);
  }
};

/**
 * Whether a module item may be shown to an ANONYMOUS visitor of the classroom's
 * public course site. Strictly narrower than isItemPublished:
 *
 *   - PAGE and SLIDE additionally require `is_public`. Published-to-students is
 *     not published-to-the-web; the author opts in per resource.
 *   - REPOSITORY and QUIZ are never shown, published or not, because the title
 *     alone leaks the assignment ("Final Project: Raytracer", "Quiz 3:
 *     Pointers") before the course wants it public.
 *   - FORM additionally requires `access: PUBLIC`. A PUBLIC form is already a
 *     link anyone may open and fill without signing in — `access` is the
 *     author's opt-in, exactly as `is_public` is for a page or slide. A
 *     CLASSROOM form is members-only and is never named on the public site.
 *
 * This is a predicate about the ITEM, not about whether a row appears. The
 * public schedule reads it together with isItemPublished and renders a typed,
 * title-free placeholder in between the two (site.listPublicModulesForViewer) —
 * so `false` here means "never with its title", not "never at all".
 *
 * Members (any role) go through isItemPublished instead: a signed-in student
 * still must not see an unpublished repo just because its module is public.
 */
export const isItemPubliclyVisible = (item: ModuleItemVisibility): boolean => {
  switch (item.item_type) {
    case 'PAGE':
      return !!item.page && !item.page.is_draft && item.page.is_public;
    case 'SLIDE':
      return !!item.slide && !item.slide.is_draft && item.slide.is_public;
    case 'FORM':
      return !!item.form && item.form.status !== 'DRAFT' && item.form.access === 'PUBLIC';
    case 'REPOSITORY':
    case 'QUIZ':
      return false;
    default:
      return unhandledItemType(item.item_type);
  }
};

const isItemTargetInClassroom = (item: ModuleItemWithTargets, classroomId: string): boolean => {
  switch (item.item_type) {
    case 'PAGE':
      return item.page?.classroom_id === classroomId;
    case 'SLIDE':
      return item.slide?.classroom_id === classroomId;
    case 'REPOSITORY':
      return item.repository?.classroom_id === classroomId;
    case 'QUIZ':
      return item.quiz?.classroom_id === classroomId;
    case 'FORM':
      return item.form?.classroom_id === classroomId;
    default:
      return unhandledItemType(item.item_type);
  }
};

const findClassroomIdBySlug = async (classroomSlug: string) => {
  const classroom = await getPrisma().classroom.findUnique({
    where: { slug: classroomSlug },
    select: { id: true },
  });
  return classroom?.id ?? null;
};

/**
 * List every Module in a classroom (by slug), ordered for display, with an
 * item count for the index.
 */
export const findByClassroomSlug = async (classroomSlug: string) => {
  const classroomId = await findClassroomIdBySlug(classroomSlug);
  if (!classroomId) return [];

  return getPrisma().module.findMany({
    where: { classroom_id: classroomId },
    include: { _count: { select: { items: true, assignments: true } } },
    orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
  });
};

/**
 * One module with everything it owns, for the admin module page: its
 * assignments of every kind (targets resolved) and its ordered content items
 * scoped to the classroom.
 */
export const listModuleContents = async (moduleId: string, classroomId: string) => {
  if (!isScopedId(moduleId) || !isScopedId(classroomId)) return null;
  const module = await getPrisma().module.findFirst({
    where: { id: moduleId, classroom_id: classroomId },
    include: DETAIL_INCLUDE,
  });
  if (!module) return null;
  return {
    ...module,
    items: module.items.filter(item => isItemTargetInClassroom(item, classroomId)),
  };
};

/**
 * Find a single Module within a classroom by its slug (falls back to title),
 * with its ordered items, for the admin builder and the detail page.
 */
export const findByClassroomSlugAndModuleSlug = async (
  classroomSlug: string,
  moduleSlug: string
) => {
  const classroomId = await findClassroomIdBySlug(classroomSlug);
  if (!classroomId) return null;

  const module = await getPrisma().module.findFirst({
    where: {
      classroom_id: classroomId,
      OR: [{ slug: moduleSlug }, { title: moduleSlug }],
    },
    include: DETAIL_INCLUDE,
  });
  if (!module) return null;

  return {
    ...module,
    items: module.items.filter(item => isItemTargetInClassroom(item, classroomId)),
  };
};

/**
 * Every module in a classroom with everything each one owns, in display
 * order, for the admin Modules page (one expandable card per module).
 */
export const listModuleContentsForClassroom = async (classroomId: string) => {
  const modules = await getPrisma().module.findMany({
    where: { classroom_id: classroomId },
    include: DETAIL_INCLUDE,
    orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
  });
  return modules.map(m => ({
    ...m,
    items: m.items.filter(item => isItemTargetInClassroom(item, classroomId)),
  }));
};

export const findById = async (id: string) => {
  return getPrisma().module.findUnique({ where: { id }, include: DETAIL_INCLUDE });
};

/**
 * List a classroom's modules with their ordered items for the read-only
 * student/assistant tree. Students (`includeUnpublished = false`) see only
 * published modules and published items, and only the assignments the
 * student-visibility rule admits (`openToStudents`, which reads
 * `quizzesVisible` for quiz assignments); the teaching team sees everything.
 *
 * `includeScheduled` also keeps, for students, the assignments that are ready
 * except for a `release_at` still ahead (`scheduledForStudents`), so the
 * student Modules page can list them as "Opens Tue 2:00 PM". The caller must
 * then send only their title and dates: the rows returned are whole.
 */
export const listForClassroom = async (
  classroomSlug: string,
  {
    includeUnpublished = false,
    quizzesVisible = false,
    includeScheduled = false,
  }: { includeUnpublished?: boolean; quizzesVisible?: boolean; includeScheduled?: boolean } = {}
) => {
  const classroomId = await findClassroomIdBySlug(classroomSlug);
  if (!classroomId) return [];

  const modules = await getPrisma().module.findMany({
    where: {
      classroom_id: classroomId,
      ...(includeUnpublished ? {} : { is_published: true }),
    },
    include: DETAIL_INCLUDE,
    orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
  });

  // Legacy QUIZ items are left out for every viewer: a quiz sits in a module
  // through its assignment, which is listed with the module's assignments.
  const modulesWithScopedItems = modules.map(m => ({
    ...m,
    items: m.items.filter(
      item => item.item_type !== ModuleItemType.QUIZ && isItemTargetInClassroom(item, classroomId)
    ),
  }));

  if (includeUnpublished) return modulesWithScopedItems;

  // Drop items that are not published, and assignments students cannot see
  // under the one visibility rule the Assignments page, the dashboard and the
  // calendar also apply: published, a REPO one's repository published (until
  // then no student repo exists to submit through), a quiz only where quizzes
  // are visible, a quiz or form neither a draft nor before `release_at`.
  // Module-level publish is already filtered in the query.
  const now = new Date();
  return modulesWithScopedItems.map(m => ({
    ...m,
    items: m.items.filter(isItemPublished),
    assignments: (m.assignments ?? []).filter(
      a =>
        openToStudents(a, now, { quizzesVisible }) ||
        (includeScheduled && scheduledForStudents(a, now, { quizzesVisible }))
    ),
  }));
};

/**
 * Cheap existence check used to drive student/assistant nav: does this classroom
 * have any modules? Students gate on published modules; staff (who preview
 * drafts) pass `includeUnpublished` to count drafts too.
 */
export const hasModulesForClassroom = async (
  classroomSlug: string,
  { includeUnpublished = false }: { includeUnpublished?: boolean } = {}
): Promise<boolean> => {
  const classroomId = await findClassroomIdBySlug(classroomSlug);
  if (!classroomId) return false;
  const count = await getPrisma().module.count({
    where: {
      classroom_id: classroomId,
      ...(includeUnpublished ? {} : { is_published: true }),
    },
  });
  return count > 0;
};

/**
 * The content types a module item can point at, with the minimal fields the
 * admin "add item" picker needs (id, label, and publish state for a pill).
 * Forms additionally carry `access` and `closes_at`, which the picker shows so
 * the instructor can tell a members-only form from a public one and see the
 * close date that will render as the item's due date. Quizzes and forms are
 * also what the assignment form picks a QUIZ / FORM target from.
 */
export const getCandidateContent = async (classroomId: string) => {
  const prisma = getPrisma();
  const [pages, slides, quizzes, forms] = await Promise.all([
    prisma.page.findMany({
      where: { classroom_id: classroomId },
      select: { id: true, title: true, is_draft: true },
      orderBy: { title: 'asc' },
    }),
    prisma.slide.findMany({
      where: { classroom_id: classroomId },
      select: { id: true, title: true, is_draft: true },
      orderBy: { title: 'asc' },
    }),
    prisma.quiz.findMany({
      where: { classroom_id: classroomId },
      select: { id: true, name: true, status: true },
      orderBy: { name: 'asc' },
    }),
    prisma.form.findMany({
      where: { classroom_id: classroomId },
      select: { id: true, title: true, slug: true, status: true, access: true, closes_at: true },
      orderBy: { title: 'asc' },
    }),
  ]);
  return { pages, slides, quizzes, forms };
};

/**
 * Create a module at the end of the classroom's list. Recorded for `actor`:
 * MODULES / CREATE on the new module, with its `title` (`actor: null`: no row).
 */
export const create = async (
  classroomId: string,
  input: ModuleWriteInput,
  actor: AuditActor | null
) => {
  const prisma = getPrisma();
  // Position 0 is the top of the Modules page, so a new module has to be
  // placed explicitly at the end instead of taking the column default.
  const last = await prisma.module.findFirst({
    where: { classroom_id: classroomId },
    orderBy: { position: 'desc' },
    select: { position: true },
  });
  const module = await prisma.module.create({
    data: {
      classroom_id: classroomId,
      title: input.title,
      slug: titleToIdentifier(input.title),
      description: input.description ?? null,
      position: last ? last.position + 1 : 0,
    },
  });
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'MODULES',
    resourceId: module.id,
    action: 'CREATE',
    data: { title: module.title },
  });
  return { module, audit };
};

/** Lock one module row in a transaction (the lock every module writer takes). */
const lockModuleTx = (tx: Prisma.TransactionClient, moduleId: string) =>
  tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM modules WHERE id = ${moduleId} FOR UPDATE`;

const assertModuleInClassroom = async (moduleId: string, classroomId: string) => {
  if (!isScopedId(moduleId) || !isScopedId(classroomId)) {
    throw new Error('Module not found in classroom');
  }
  const module = await getPrisma().module.findFirst({
    where: { id: moduleId, classroom_id: classroomId },
    select: { id: true },
  });
  if (!module) throw new Error('Module not found in classroom');
};

const assertTargetInClassroom = async (
  type: ContentItemType,
  targetId: string,
  classroomId: string
) => {
  if (!isScopedId(targetId)) throw new Error('Module item target not found in classroom');
  const prisma = getPrisma();
  const select = { id: true };
  let target: { id: string } | null = null;

  switch (type) {
    case ModuleItemType.PAGE:
      target = await prisma.page.findFirst({
        where: { id: targetId, classroom_id: classroomId },
        select,
      });
      break;
    case ModuleItemType.QUIZ:
      target = await prisma.quiz.findFirst({
        where: { id: targetId, classroom_id: classroomId },
        select,
      });
      break;
    case ModuleItemType.SLIDE:
      target = await prisma.slide.findFirst({
        where: { id: targetId, classroom_id: classroomId },
        select,
      });
      break;
    case ModuleItemType.FORM:
      target = await prisma.form.findFirst({
        where: { id: targetId, classroom_id: classroomId },
        select,
      });
      break;
    default:
      return unhandledItemType(type);
  }

  if (!target) throw new Error('Module item target not found in classroom');
};

/**
 * Update a module's title and description (the slug never changes). The
 * values it replaces are read in the same transaction, under the module row's
 * lock, and the change is recorded for `actor` after the commit: MODULES /
 * UPDATE with the new `title`, the changed `fields` and, when the title
 * changed, `previous_title` (a description is recorded by name only). A save
 * that changes nothing, or `actor: null`: no row.
 */
export const updateForClassroom = async (
  id: string,
  classroomId: string,
  input: ModuleWriteInput,
  actor: AuditActor | null
) => {
  await assertModuleInClassroom(id, classroomId);
  const { before, module } = await getPrisma().$transaction(async tx => {
    await lockModuleTx(tx, id);
    const before = await tx.module.findUnique({
      where: { id },
      select: { title: true, description: true },
    });
    // Slug is set once on creation and never updated, matching Repository/Assignment.
    const module = await tx.module.update({
      where: { id },
      data: { title: input.title, description: input.description ?? null },
    });
    return { before, module };
  });
  const fields = [
    ...(before?.title !== module.title ? ['title'] : []),
    ...((before?.description ?? null) !== (module.description ?? null) ? ['description'] : []),
  ];
  const audit =
    fields.length > 0
      ? await recordForActor(actor, {
          classroomId,
          resourceType: 'MODULES',
          resourceId: module.id,
          action: 'UPDATE',
          data: {
            title: module.title,
            fields,
            ...(fields.includes('title') ? { previous_title: before?.title ?? null } : {}),
          },
        })
      : NO_SERVICE_AUDIT;
  return { module, audit };
};

/** `code` on the Error `deleteById` throws for a module held only by hidden quizzes. */
export const MODULE_HAS_HIDDEN_QUIZZES = 'MODULE_HAS_HIDDEN_QUIZZES';

/**
 * What every surface (the Modules page, MCP `module_delete`) says when a module
 * whose only assignments are quiz ones is refused while the classroom does not
 * show quizzes: to its owner the module looks empty, so the reason has to be
 * said. Names no quiz and counts none.
 */
export const MODULE_HIDDEN_QUIZZES_MESSAGE =
  "This module holds quizzes, which this class doesn't show (quizzes need Pro and the " +
  "Quizzes setting turned on), so it wasn't deleted. When the class shows quizzes, move or " +
  'delete them, then delete the module.';

/** Whether `error` is `deleteById`'s refusal of a module held only by hidden quizzes. */
export const isHiddenQuizzesRefusal = (error: unknown): error is Error & { code: string } =>
  error instanceof Error && (error as { code?: unknown }).code === MODULE_HAS_HIDDEN_QUIZZES;

/**
 * Delete a module. A module that still owns assignments is refused, whatever
 * the classroom shows: deleting it would cascade into their submissions,
 * grades and regrades (and a quiz assignment's attempts lose their place).
 *
 * Where the classroom does not show quizzes (`quizzesHidden`, the caller's
 * reading of the classroom, the one its listing used), its owner cannot see
 * quiz assignments, so a module whose only assignments are quiz ones looks
 * empty. That module is refused too, never deleted with them (an import onto
 * the Free plan copies quizzes that stay hidden, so such modules are
 * expected), with a coded error (`MODULE_HAS_HIDDEN_QUIZZES`,
 * `MODULE_HIDDEN_QUIZZES_MESSAGE`) so every surface can say why. Any other
 * refusal for assignments throws 'Module still has assignments'.
 *
 * Recorded for `actor` after the commit: MODULES / DELETE on the module, with
 * its `title`, `slug`, `was_published` and `items_removed` (every item row
 * that went with it). `actor: null`: no row. A refusal records nothing.
 */
export const deleteById = async (
  id: string,
  classroomId: string,
  { quizzesHidden = false }: { quizzesHidden?: boolean },
  actor: AuditActor | null
) => {
  await assertModuleInClassroom(id, classroomId);
  const deleted = await getPrisma().$transaction(async tx => {
    // The module row is locked for the check and the delete together. An
    // assignment being moved in at the same moment (assignment.moveToModuleEnd
    // takes this lock; any other write of `module_id` needs a key-share on the
    // row) either lands first and is counted below, or waits and finds the
    // module gone. Without the lock it could land between the two statements
    // and be cascade-deleted with its submissions.
    const locked = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM modules WHERE id = ${id} FOR UPDATE`;
    // Another delete of this module finished while this one waited for the row.
    if (locked.length === 0) throw new Error('Module not found in classroom');
    // A module that still owns assignments cannot go: deleting it would cascade
    // into their submissions, grades and regrades. Move or delete them first.
    const owned = await tx.assignment.findMany({
      where: { module_id: id },
      select: { type: true },
    });
    if (owned.length > 0) {
      // Held only by quiz assignments its owner cannot see: say why, since
      // the module looks empty to them.
      if (quizzesHidden && owned.every(a => a.type === 'QUIZ')) {
        throw Object.assign(new Error(MODULE_HIDDEN_QUIZZES_MESSAGE), {
          code: MODULE_HAS_HIDDEN_QUIZZES,
        });
      }
      throw new Error('Module still has assignments');
    }
    const itemsRemoved = await tx.moduleItem.count({ where: { module_id: id } });
    // ModuleItem rows cascade; the underlying pages/quizzes/slides/forms remain.
    const module = await tx.module.delete({ where: { id } });
    return { module, itemsRemoved };
  });
  const { module, itemsRemoved } = deleted;
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'MODULES',
    resourceId: module.id,
    action: 'DELETE',
    data: {
      title: module.title,
      slug: module.slug,
      was_published: module.is_published,
      items_removed: itemsRemoved,
    },
  });
  return { module, audit };
};

/**
 * Set one boolean column of a module, reading the value it replaces in the
 * same transaction under the module row's lock. Whether it changed decides
 * the audit row.
 */
const setFlag = async (id: string, column: 'is_published' | 'is_public', value: boolean) =>
  getPrisma().$transaction(async tx => {
    await lockModuleTx(tx, id);
    const before = await tx.module.findUnique({
      where: { id },
      select: { is_published: true, is_public: true },
    });
    const module = await tx.module.update({ where: { id }, data: { [column]: value } });
    return { module, changed: before?.[column] !== value };
  });

/**
 * Publish or unpublish a module. Recorded for `actor` when the flag changed:
 * MODULES / UPDATE with `published`. Setting the value it already has, or
 * `actor: null`: no row.
 */
export const setPublished = async (
  id: string,
  isPublished: boolean,
  classroomId: string,
  actor: AuditActor | null
) => {
  await assertModuleInClassroom(id, classroomId);
  const { module, changed } = await setFlag(id, 'is_published', isPublished);
  const audit = changed
    ? await recordForActor(actor, {
        classroomId,
        resourceType: 'MODULES',
        resourceId: module.id,
        action: 'UPDATE',
        data: { published: isPublished },
      })
    : NO_SERVICE_AUDIT;
  return { module, audit };
};

/**
 * Toggle a module's visibility on the classroom's public course site.
 *
 * Independent of setPublished on purpose: the site shows a module only when
 * BOTH flags are true, so this can be turned on ahead of time without leaking
 * anything, and turning a site on never publishes coursework by itself.
 *
 * Recorded for `actor` when the flag changed: MODULES / UPDATE with `public`.
 * Setting the value it already has, or `actor: null`: no row.
 */
export const setPublic = async (
  id: string,
  isPublic: boolean,
  classroomId: string,
  actor: AuditActor | null
) => {
  await assertModuleInClassroom(id, classroomId);
  const { module, changed } = await setFlag(id, 'is_public', isPublic);
  const audit = changed
    ? await recordForActor(actor, {
        classroomId,
        resourceType: 'MODULES',
        resourceId: module.id,
        action: 'UPDATE',
        data: { public: isPublic },
      })
    : NO_SERVICE_AUDIT;
  return { module, audit };
};

/** Why a QUIZ item is not added: a quiz reaches a module through its assignment. */
export const QUIZ_ITEM_REFUSAL =
  'A quiz is placed in a module from the quiz form (or quiz_create / quiz_update with module_id)';

/**
 * Append a content item of the given type to a module (at max position + 1).
 * The unique (module, target) constraint prevents adding the same item twice.
 * REPOSITORY is not a content item any more: a repository reaches a module
 * only through a REPO assignment (see the legacy block at the bottom). Nor is
 * QUIZ: a quiz is placed in a module by its assignment, which the quiz form
 * writes; QUIZ items are no longer written and are ignored when ordering.
 *
 * Recorded for `actor`: MODULE_ITEM / CREATE on the new item, with its
 * `module_id`, `item_type`, `target_id` and `position`. `actor: null`: no row.
 */
export const addItem = async (
  moduleId: string,
  type: ContentItemType,
  targetId: string,
  classroomId: string,
  actor: AuditActor | null
) => {
  const prisma = getPrisma();
  if (type === ModuleItemType.QUIZ) throw new Error(QUIZ_ITEM_REFUSAL);
  if (!CONTENT_ITEM_TYPES.includes(type)) {
    throw new Error('Repositories are attached to assignments, not placed in modules as items');
  }
  await assertModuleInClassroom(moduleId, classroomId);
  await assertTargetInClassroom(type, targetId, classroomId);
  const last = await prisma.moduleItem.findFirst({
    where: { module_id: moduleId },
    orderBy: { position: 'desc' },
    select: { position: true },
  });
  const position = last ? last.position + 1 : 0;

  const item = await prisma.moduleItem.create({
    data: {
      module_id: moduleId,
      item_type: type,
      position,
      [ITEM_TYPE_COLUMN[type]]: targetId,
    },
  });
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'MODULE_ITEM',
    resourceId: item.id,
    action: 'CREATE',
    data: { module_id: moduleId, item_type: type, target_id: targetId, position: item.position },
  });
  return { item, audit };
};

/** The id a module item points at, whichever column holds it. */
const itemTargetId = (item: Record<string, unknown>): string | null => {
  for (const column of Object.values(ITEM_TYPE_COLUMN)) {
    if (typeof item[column] === 'string') return item[column] as string;
  }
  return null;
};

/**
 * Remove an item from its module (the page, slide or form stays). Recorded
 * for `actor`: MODULE_ITEM / DELETE on the item, with its `module_id`,
 * `item_type` and `target_id`. `actor: null`: no row.
 */
export const removeItem = async (
  moduleItemId: string,
  classroomId: string,
  actor: AuditActor | null
) => {
  if (!isScopedId(moduleItemId) || !isScopedId(classroomId)) {
    throw new Error('Module item not found in classroom');
  }
  const moduleItem = await getPrisma().moduleItem.findFirst({
    where: { id: moduleItemId, module: { classroom_id: classroomId } },
    select: { id: true },
  });
  if (!moduleItem) throw new Error('Module item not found in classroom');
  const item = await getPrisma().moduleItem.delete({ where: { id: moduleItemId } });
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'MODULE_ITEM',
    resourceId: item.id,
    action: 'DELETE',
    data: {
      module_id: item.module_id,
      item_type: item.item_type,
      target_id: itemTargetId(item),
    },
  });
  return { item, audit };
};

/**
 * A reorder replaces every position in one go, so the caller has to hand back
 * exactly the rows it was given: a short, padded or foreign list would leave
 * the rest of the list sitting on stale positions.
 */
const assertSameSet = (existing: string[], ordered: string[], message: string) => {
  const existingIds = new Set(existing);
  const orderedIds = new Set(ordered);
  const matches =
    existingIds.size === ordered.length &&
    orderedIds.size === ordered.length &&
    ordered.every(id => existingIds.has(id));
  if (!matches) throw new Error(message);
};

/**
 * Persist a new ordering for a module's items. `orderedItemIds` is the full
 * list of ModuleItem ids in their new order; each row's position becomes its
 * index.
 *
 * Recorded for `actor` when the order changed: MODULES / UPDATE on the
 * module, `kind: 'ITEMS'`, with the rows that moved and their new places
 * (`orderAudit.ts`), read against the order in place under the module row's
 * lock. The same order again, or `actor: null`: no row.
 */
export const reorderItems = async (
  moduleId: string,
  orderedItemIds: string[],
  classroomId: string,
  actor: AuditActor | null
) => {
  if (!isScopedIdList(orderedItemIds)) throw new Error('Ordered item ids must match module items');
  await assertModuleInClassroom(moduleId, classroomId);

  const before = await getPrisma().$transaction(async tx => {
    // The module row lock a move into or out of this module takes (#567), so
    // the item set checked below is the one written: a move can't land
    // between the read and the writes and leave two items on one position.
    await tx.$queryRaw`SELECT id FROM modules WHERE id = ${moduleId} FOR UPDATE`;

    // Legacy REPOSITORY and QUIZ items are not part of the content list (a
    // quiz is placed by its assignment), so the caller orders only the
    // content items; those rows keep their positions.
    const existingItems = await tx.moduleItem.findMany({
      where: { module_id: moduleId, item_type: { notIn: LEGACY_ITEM_TYPES } },
      orderBy: { position: 'asc' },
      select: { id: true },
    });
    assertSameSet(
      existingItems.map(item => item.id),
      orderedItemIds,
      'Ordered item ids must match module items'
    );

    for (const [index, id] of orderedItemIds.entries()) {
      await tx.moduleItem.update({
        where: { id, module_id: moduleId },
        data: { position: index },
      });
    }
    return existingItems.map(item => item.id);
  });
  const change = reorderAuditData('ITEMS', before, orderedItemIds);
  const audit = change
    ? await recordForActor(actor, {
        classroomId,
        resourceType: 'MODULES',
        resourceId: moduleId,
        action: 'UPDATE',
        data: change,
      })
    : NO_SERVICE_AUDIT;
  return { audit };
};

/**
 * Is this a unique violation on one of ModuleItem's (module_id, <target>)
 * indexes? All five mean the same thing to a caller — that module already
 * holds this page, slide, quiz or form — so they are matched as a group, by
 * `module_id` appearing in the reported field set. Prisma does not pin
 * `meta.target`: it arrives as field names, the raw constraint name, or that
 * name inside a one-element array depending on driver and version.
 */
export const isModuleItemDuplicate = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  if ((error as { code?: unknown }).code !== 'P2002') return false;
  const raw = uniqueViolationTarget(error);
  const tokens = (Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [])
    .map(token => String(token).trim().toLowerCase())
    .filter(Boolean);
  return tokens.some(token => token.includes('module_id'));
};

/** Close the gap a departing item leaves behind, so positions stay 0..n-1. */
const compactItemsTx = async (tx: Prisma.TransactionClient, moduleId: string) => {
  const remaining = await tx.moduleItem.findMany({
    where: { module_id: moduleId, item_type: { notIn: LEGACY_ITEM_TYPES } },
    orderBy: { position: 'asc' },
    select: { id: true },
  });
  for (const [index, item] of remaining.entries()) {
    await tx.moduleItem.update({ where: { id: item.id }, data: { position: index } });
  }
};

const compactItems = (moduleId: string) =>
  getPrisma().$transaction(tx => compactItemsTx(tx, moduleId));

/**
 * Move a content item into `toModuleId` and give that module the ordering the
 * caller hands over. `orderedItemIds` is the TARGET module's full list after
 * the move, the moved id included; the module the item came from is compacted
 * behind it. Passing the module the item is already in is a plain reorder.
 *
 * A move is recorded for `actor`: MODULE_ITEM / UPDATE on the item, with the
 * `module_id` it moved to, `from_module_id` and its `position` there. When
 * the move is saved and the reorder or compaction after it fails, the move is
 * still recorded (without `position` when its place was not saved) and the
 * error is thrown. A plain
 * reorder is recorded as `reorderItems` records one. `actor: null`: no row.
 */
export const moveItemToModule = async (
  moduleItemId: string,
  toModuleId: string,
  orderedItemIds: string[],
  classroomId: string,
  actor: AuditActor | null
): Promise<{ audit: ServiceAudit }> => {
  const prisma = getPrisma();
  if (!isScopedId(moduleItemId)) throw new Error('Module item not found in classroom');
  if (!isScopedIdList(orderedItemIds)) throw new Error('Ordered item ids must match module items');
  await assertModuleInClassroom(toModuleId, classroomId);

  const item = await prisma.moduleItem.findFirst({
    where: { id: moduleItemId, module: { classroom_id: classroomId } },
    select: { id: true, module_id: true, item_type: true },
  });
  if (!item) throw new Error('Module item not found in classroom');
  // Legacy pointers are invisible in the UI and keep their positions; nothing
  // should be able to drag one somewhere else. A quiz moves with its
  // assignment.
  if (item.item_type === 'REPOSITORY') throw new Error('Repository items cannot be moved');
  if (item.item_type === 'QUIZ') throw new Error(QUIZ_ITEM_REFUSAL);

  const fromModuleId = item.module_id;
  if (fromModuleId !== toModuleId) {
    try {
      await prisma.moduleItem.update({
        where: { id: moduleItemId },
        data: { module_id: toModuleId },
      });
    } catch (error: unknown) {
      if (isModuleItemDuplicate(error)) throw new Error('That module already has this item');
      throw error;
    }
  }

  if (fromModuleId === toModuleId) {
    return reorderItems(toModuleId, orderedItemIds, classroomId, actor);
  }
  // The move's own row says where the item went; the reorder that places it
  // is part of that move. The move is saved by now, so it is recorded even
  // when placing it fails (without a position, which was not saved), and the
  // failure is then thrown as it came.
  const recordMove = (placed: boolean) =>
    recordForActor(actor, {
      classroomId,
      resourceType: 'MODULE_ITEM',
      resourceId: item.id,
      action: 'UPDATE',
      data: {
        module_id: toModuleId,
        from_module_id: fromModuleId,
        ...(placed ? { position: orderedItemIds.indexOf(item.id) } : {}),
      },
    });
  let placed = false;
  try {
    await reorderItems(toModuleId, orderedItemIds, classroomId, null);
    placed = true;
    await compactItems(fromModuleId);
  } catch (error: unknown) {
    await recordMove(placed).catch(() => undefined);
    throw error;
  }
  const audit = await recordMove(true);
  return { audit };
};

/**
 * Move a content item to the end of `toModuleId`, closing the gap in the
 * module it left. The item row moves, so the page, slide or form keeps its
 * single place in the curriculum instead of being added twice. Both module
 * rows are locked in id order, as `moveToModuleEnd` for assignments locks
 * them, so concurrent moves each land on their own position.
 *
 * Recorded for `actor`: MODULE_ITEM / UPDATE on the item, with the
 * `module_id` it moved to, `from_module_id` and its `position` there.
 * `actor: null`: no row.
 */
export const moveItemToModuleEnd = async (
  moduleItemId: string,
  toModuleId: string,
  classroomId: string,
  actor: AuditActor | null
) => {
  if (!isScopedId(moduleItemId)) throw new Error('Module item not found in classroom');
  await assertModuleInClassroom(toModuleId, classroomId);

  let item: { id: string; item_type: ModuleItemType; position: number; from_module_id: string };
  try {
    item = await getPrisma().$transaction(async tx => {
      const item = await tx.moduleItem.findFirst({
        where: { id: moduleItemId, module: { classroom_id: classroomId } },
        select: { module_id: true, item_type: true },
      });
      if (!item) throw new Error('Module item not found in classroom');
      if (item.item_type === 'REPOSITORY') throw new Error('Repository items cannot be moved');
      if (item.item_type === 'QUIZ') throw new Error(QUIZ_ITEM_REFUSAL);
      const fromModuleId = item.module_id;
      if (fromModuleId === toModuleId) throw new Error('That item is already in this module');

      for (const moduleId of [fromModuleId, toModuleId].sort()) {
        await tx.$queryRaw`SELECT id FROM modules WHERE id = ${moduleId} FOR UPDATE`;
      }

      const last = await tx.moduleItem.findFirst({
        where: { module_id: toModuleId },
        orderBy: { position: 'desc' },
        select: { position: true },
      });
      const moved = await tx.moduleItem.update({
        where: { id: moduleItemId },
        data: { module_id: toModuleId, position: last ? last.position + 1 : 0 },
        select: { id: true, item_type: true, position: true },
      });
      await compactItemsTx(tx, fromModuleId);

      return { ...moved, from_module_id: fromModuleId };
    });
  } catch (error: unknown) {
    if (isModuleItemDuplicate(error)) throw new Error('That module already has this item');
    throw error;
  }
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'MODULE_ITEM',
    resourceId: item.id,
    action: 'UPDATE',
    data: { module_id: toModuleId, from_module_id: item.from_module_id, position: item.position },
  });
  return { item, audit };
};

/**
 * The other modules of the classroom that already list this page, slide or
 * form, so adding it again can say it is now in two places.
 */
export const findOtherModulesHolding = async (
  type: ContentItemType,
  targetId: string,
  exceptModuleId: string,
  classroomId: string
) =>
  getPrisma().module.findMany({
    where: {
      classroom_id: classroomId,
      id: { not: exceptModuleId },
      items: { some: { item_type: type, [ITEM_TYPE_COLUMN[type]]: targetId } },
    },
    orderBy: { position: 'asc' },
    select: { id: true, title: true },
  });

/**
 * Persist a new ordering for a classroom's modules. `orderedModuleIds` is the
 * full list of module ids in their new order; each row's position becomes its
 * index, which is what the Modules page and every student-facing tree read.
 *
 * Recorded for `actor` when the order changed: MODULES / UPDATE with no
 * resource id (the list is the classroom's), `kind: 'MODULES'`, with the
 * modules that moved and their new places (`orderAudit.ts`), read against the
 * order in place once every module row is locked. The same order again, or
 * `actor: null`: no row.
 */
export const reorderModules = async (
  classroomId: string,
  orderedModuleIds: string[],
  actor: AuditActor | null
) => {
  if (!isScopedId(classroomId) || !isScopedIdList(orderedModuleIds)) {
    throw new Error('Ordered module ids must match the classroom modules');
  }
  const prisma = getPrisma();

  const existing = await prisma.module.findMany({
    where: { classroom_id: classroomId },
    select: { id: true },
  });
  assertSameSet(
    existing.map(m => m.id),
    orderedModuleIds,
    'Ordered module ids must match the classroom modules'
  );

  const before = await prisma.$transaction(async tx => {
    // Lock in id order, as an assignment move and module.deleteById do, so a
    // reorder and a move running together cannot deadlock.
    for (const id of [...orderedModuleIds].sort()) {
      await tx.$queryRaw`SELECT id FROM modules WHERE id = ${id} FOR UPDATE`;
    }
    // The order in place, read under the locks: what this write replaces.
    const current = await tx.module.findMany({
      where: { id: { in: orderedModuleIds }, classroom_id: classroomId },
      orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
      select: { id: true },
    });
    for (const [index, id] of orderedModuleIds.entries()) {
      await tx.module.update({
        where: { id, classroom_id: classroomId },
        data: { position: index },
      });
    }
    return current.map(m => m.id);
  });
  const change = reorderAuditData('MODULES', before, orderedModuleIds);
  const audit = change
    ? await recordForActor(actor, {
        classroomId,
        resourceType: 'MODULES',
        resourceId: null,
        action: 'UPDATE',
        data: change,
      })
    : NO_SERVICE_AUDIT;
  return { audit };
};

// The content item types callers (routes/UI) may add, without importing Prisma.
// QUIZ is not one: a quiz reaches a module through its assignment.
export const CONTENT_ITEM_TYPES: ContentItemType[] = [
  ModuleItemType.PAGE,
  ModuleItemType.SLIDE,
  ModuleItemType.FORM,
];

/**
 * Item types kept read-only: no new rows, left out of every ordering. QUIZ
 * items predate quiz assignments (the migration gave each quiz in a module
 * an assignment) and are deleted in a later cleanup.
 */
const LEGACY_ITEM_TYPES: ModuleItemType[] = [ModuleItemType.REPOSITORY, ModuleItemType.QUIZ];

// ── Legacy REPOSITORY items ──────────────────────────────────────────────────
// `ModuleItemType.REPOSITORY` rows predate typed assignments. They are kept
// read-only and no UI renders them; nothing writes new ones, `addItem` refuses
// the type, and the visibility predicates above still resolve them from the
// repository's own publish flag. Dropping the enum value is a later cleanup.
/** @deprecated Use CONTENT_ITEM_TYPES; REPOSITORY is read-only. */
export const MODULE_ITEM_TYPES: ModuleItemType[] = [
  ...CONTENT_ITEM_TYPES,
  ModuleItemType.QUIZ,
  ModuleItemType.REPOSITORY,
];

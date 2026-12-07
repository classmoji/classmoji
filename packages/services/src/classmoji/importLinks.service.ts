/**
 * importLinks.service.ts — the class-to-class import's copy of the rows that
 * LINK coursework to content, once both ends exist in the target:
 *
 *   - `page_links` / `slide_links`: a page or deck attached to a repository, to
 *     one assignment, or to a quiz as its source material (`order`);
 *   - `calendar_event_page_links`, `_slide_links`, `_assignment_links`: what a
 *     calendar event (and one occurrence of it) links to, with the month view's
 *     star (`featured`).
 *
 * A link is copied only when BOTH of its ends were copied: its page, deck or
 * event through the import's id maps, its repository, quiz or form through
 * theirs, and its assignment through the assignment's counterpart, found from
 * what makes an assignment unique in the target (a REPO assignment by its
 * repository's copy and its title, a QUIZ assignment by its quiz's copy, a
 * FORM assignment by its form's copy). Any other link is left out, counted and
 * never warned about: leaving out what the importer did not choose is not a
 * failure.
 *
 * Never a row naming another classroom's id. The source links are read with
 * BOTH ends in the source classroom, and every id a map hands over is proven to
 * be in the target classroom (one query per kind) before anything is written;
 * a map entry that is not is dropped as if it were absent.
 *
 * Idempotent, so the import can call it from the create request and again from
 * the background run, and a retried run can call it once more: each copied row
 * gets an id derived from the target classroom, its table and its source row
 * (`uuidV5`), and every insert skips a row that is already there. The counts
 * are the links in place after the call, whichever call wrote them.
 *
 * Set-based: a fixed number of queries whatever the number of links.
 *
 * `orderImportedModuleAssignments` uses the same assignment match to put each
 * copied module's assignments back in the source's order once they all exist.
 */
import getPrisma from '@classmoji/database';
import type { Prisma } from '@classmoji/database/client';
import { uuidV5 } from '../media/uuidV5.ts';
import { DASHBOARD_START_PAGE, START_PAGE_PREFIX } from './classroomConfigImport.service.ts';

/** Fixed namespace of the copied link ids (never change: a retry finds rows by it). */
const LINK_COPY_NAMESPACE = '50a0a49e-2bce-488d-8ff8-50098e93aa00';

type LinkTable =
  | 'page_links'
  | 'slide_links'
  | 'calendar_event_page_links'
  | 'calendar_event_slide_links'
  | 'calendar_event_assignment_links';

/** The id a target classroom gives its copy of one source link row. */
export const copiedLinkId = (targetClassroomId: string, table: LinkTable, sourceLinkId: string) =>
  uuidV5(LINK_COPY_NAMESPACE, `${targetClassroomId}:${table}:${sourceLinkId}`);

/** Source id → target id, per kind; every map is optional. */
export interface ImportLinkIdMaps {
  repositories?: Readonly<Record<string, string>>;
  quizzes?: Readonly<Record<string, string>>;
  pages?: Readonly<Record<string, string>>;
  slides?: Readonly<Record<string, string>>;
  forms?: Readonly<Record<string, string>>;
  calendar_events?: Readonly<Record<string, string>>;
}

export interface ImportLinksSummary {
  /** Page and deck links to repositories, assignments and quizzes in place in the target. */
  content_links: number;
  /**
   * Of those, the links that place a page or deck on a repository or an
   * assignment: what the content manifest lists (a quiz link is not one).
   */
  placed_links: number;
  /** Calendar event links in place in the target. */
  calendar_links: number;
  /** Source links read but left out because one of their ends was not copied. */
  left_out: number;
}

type Db = ReturnType<typeof getPrisma>;

const unique = (values: Iterable<string>) => [...new Set(values)];

/**
 * The entries of `map` whose target id is a row of the target classroom
 * (`find` is scoped to it). Anything else is dropped.
 */
async function inTarget(
  map: Readonly<Record<string, string>> | undefined,
  find: (ids: string[]) => Promise<Array<{ id: string }>>
): Promise<Map<string, string>> {
  const entries = Object.entries(map ?? {}).filter(
    ([source, target]) => typeof source === 'string' && typeof target === 'string'
  );
  if (entries.length === 0) return new Map();
  const found = new Set((await find(unique(entries.map(([, t]) => t)))).map(row => row.id));
  return new Map(entries.filter(([, target]) => found.has(target)));
}

/** One link's target: exactly one of these is set on a row we copy. */
interface LinkTarget {
  repository_id: string | null;
  assignment_id: string | null;
  quiz_id: string | null;
}

/**
 * Copy every link between coursework and content, and every calendar event
 * link, whose two ends the import copied from `sourceClassroomId` into
 * `targetClassroomId`. See the file comment for the rules.
 */
export async function copyImportLinks({
  sourceClassroomId,
  targetClassroomId,
  idMaps,
}: {
  sourceClassroomId: string;
  targetClassroomId: string;
  idMaps: ImportLinkIdMaps;
}): Promise<ImportLinksSummary> {
  const prisma = getPrisma();
  const inSource = { classroom_id: sourceClassroomId };
  const inTargetClass = { classroom_id: targetClassroomId };
  const summary: ImportLinksSummary = {
    content_links: 0,
    placed_links: 0,
    calendar_links: 0,
    left_out: 0,
  };

  // ── The maps, each target proven to be in the target classroom ───────────
  const [pages, slides, repositories, quizzes, forms, events] = [
    await inTarget(idMaps.pages, ids =>
      prisma.page.findMany({ where: { id: { in: ids }, ...inTargetClass }, select: { id: true } })
    ),
    await inTarget(idMaps.slides, ids =>
      prisma.slide.findMany({ where: { id: { in: ids }, ...inTargetClass }, select: { id: true } })
    ),
    await inTarget(idMaps.repositories, ids =>
      prisma.repository.findMany({
        where: { id: { in: ids }, ...inTargetClass },
        select: { id: true },
      })
    ),
    await inTarget(idMaps.quizzes, ids =>
      prisma.quiz.findMany({ where: { id: { in: ids }, ...inTargetClass }, select: { id: true } })
    ),
    await inTarget(idMaps.forms, ids =>
      prisma.form.findMany({ where: { id: { in: ids }, ...inTargetClass }, select: { id: true } })
    ),
    await inTarget(idMaps.calendar_events, ids =>
      prisma.calendarEvent.findMany({
        where: { id: { in: ids }, ...inTargetClass },
        select: { id: true },
      })
    ),
  ];

  // ── The source links, both ends in the source classroom ──────────────────
  // A link's coursework end, scoped to the source: a repository or quiz by
  // its classroom, an assignment by its module's.
  const targetInSource = [
    { repository_id: { not: null }, repository: inSource },
    { assignment_id: { not: null }, assignment: { module: inSource } },
    { quiz_id: { not: null }, quiz: inSource },
  ];
  const linkSelect = {
    id: true,
    repository_id: true,
    assignment_id: true,
    quiz_id: true,
    order: true,
    created_at: true,
  } as const;
  const sourcePageLinks =
    pages.size > 0
      ? await prisma.pageLink.findMany({
          where: { page_id: { in: [...pages.keys()] }, page: inSource, OR: targetInSource },
          select: { ...linkSelect, page_id: true },
          orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
        })
      : [];
  const sourceSlideLinks =
    slides.size > 0
      ? await prisma.slideLink.findMany({
          where: { slide_id: { in: [...slides.keys()] }, slide: inSource, OR: targetInSource },
          select: { ...linkSelect, slide_id: true, slide: { select: { kind: true } } },
          orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
        })
      : [];
  const eventScope = { event_id: { in: [...events.keys()] }, event: inSource };
  const calendarSelect = {
    id: true,
    event_id: true,
    occurrence_date: true,
    order: true,
    featured: true,
    created_at: true,
  } as const;
  const sourceEventPageLinks =
    events.size > 0 && pages.size > 0
      ? await prisma.calendarEventPageLink.findMany({
          where: { ...eventScope, page_id: { in: [...pages.keys()] }, page: inSource },
          select: { ...calendarSelect, page_id: true },
          orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
        })
      : [];
  const sourceEventSlideLinks =
    events.size > 0 && slides.size > 0
      ? await prisma.calendarEventSlideLink.findMany({
          where: { ...eventScope, slide_id: { in: [...slides.keys()] }, slide: inSource },
          select: { ...calendarSelect, slide_id: true },
          orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
        })
      : [];
  const sourceEventAssignmentLinks =
    events.size > 0
      ? await prisma.calendarEventAssignmentLink.findMany({
          where: { ...eventScope, assignment: { module: inSource } },
          select: { ...calendarSelect, assignment_id: true },
          orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
        })
      : [];

  // ── Assignments: each source assignment's counterpart in the target ──────
  const assignments = await assignmentCounterparts(prisma, {
    sourceClassroomId,
    targetClassroomId,
    sourceIds: unique(
      [
        ...sourcePageLinks.map(link => link.assignment_id),
        ...sourceSlideLinks.map(link => link.assignment_id),
        ...sourceEventAssignmentLinks.map(link => link.assignment_id),
      ].filter((id): id is string => id !== null)
    ),
    repositories,
    quizzes,
    forms,
  });

  /** A link's coursework end mapped onto the target, or null to leave it out. */
  const mapTarget = (link: LinkTarget): LinkTarget | null => {
    const set = [link.repository_id, link.assignment_id, link.quiz_id].filter(id => id !== null);
    if (set.length !== 1) return null;
    const none = { repository_id: null, assignment_id: null, quiz_id: null };
    if (link.repository_id) {
      const id = repositories.get(link.repository_id);
      return id ? { ...none, repository_id: id } : null;
    }
    if (link.assignment_id) {
      const id = assignments.get(link.assignment_id);
      return id ? { ...none, assignment_id: id } : null;
    }
    const id = quizzes.get(link.quiz_id as string);
    return id ? { ...none, quiz_id: id } : null;
  };

  // ── Content links ────────────────────────────────────────────────────────
  const pageRows = sourcePageLinks.flatMap(link => {
    const target = mapTarget(link);
    const pageId = pages.get(link.page_id);
    if (!target || !pageId) return [];
    return [
      {
        id: copiedLinkId(targetClassroomId, 'page_links', link.id),
        page_id: pageId,
        ...target,
        order: link.order,
        // The source row's time: the readers that sort by it keep the
        // source's order, and a retry writes the same value.
        created_at: link.created_at,
      },
    ];
  });
  const slideRows = sourceSlideLinks.flatMap(link => {
    const target = mapTarget(link);
    const slideId = slides.get(link.slide_id);
    // A quiz's material is decks only (setQuizSourceMaterial refuses others).
    if (!target || !slideId || (target.quiz_id && link.slide.kind !== 'DECK')) return [];
    return [
      {
        id: copiedLinkId(targetClassroomId, 'slide_links', link.id),
        slide_id: slideId,
        ...target,
        order: link.order,
        created_at: link.created_at,
      },
    ];
  });
  summary.left_out +=
    sourcePageLinks.length - pageRows.length + sourceSlideLinks.length - slideRows.length;

  // skipDuplicates: the derived id makes a row this import already wrote a
  // conflict, and so does a quiz link the partial (document, quiz) index
  // already holds. The (document, repository, assignment) index is
  // nulls-distinct and holds nothing; the id is what dedupes those.
  if (pageRows.length > 0) {
    await prisma.pageLink.createMany({ data: pageRows, skipDuplicates: true });
  }
  if (slideRows.length > 0) {
    await prisma.slideLink.createMany({ data: slideRows, skipDuplicates: true });
  }
  summary.content_links = pageRows.length + slideRows.length;
  summary.placed_links = [...pageRows, ...slideRows].filter(
    row => row.repository_id || row.assignment_id
  ).length;

  // ── Calendar links ───────────────────────────────────────────────────────
  const calendarRow = <T extends { id: string; event_id: string }>(
    table: LinkTable,
    link: T & { occurrence_date: Date | null; order: number; featured: boolean; created_at: Date }
  ) => ({
    id: copiedLinkId(targetClassroomId, table, link.id),
    event_id: events.get(link.event_id) as string,
    occurrence_date: link.occurrence_date,
    order: link.order,
    featured: link.featured,
    created_at: link.created_at,
  });
  const eventPageRows = sourceEventPageLinks.flatMap(link =>
    pages.has(link.page_id)
      ? [
          {
            ...calendarRow('calendar_event_page_links', link),
            page_id: pages.get(link.page_id) as string,
          },
        ]
      : []
  );
  const eventSlideRows = sourceEventSlideLinks.flatMap(link =>
    slides.has(link.slide_id)
      ? [
          {
            ...calendarRow('calendar_event_slide_links', link),
            slide_id: slides.get(link.slide_id) as string,
          },
        ]
      : []
  );
  const eventAssignmentRows = sourceEventAssignmentLinks.flatMap(link => {
    const assignmentId = assignments.get(link.assignment_id);
    return assignmentId
      ? [{ ...calendarRow('calendar_event_assignment_links', link), assignment_id: assignmentId }]
      : [];
  });
  summary.left_out += sourceEventAssignmentLinks.length - eventAssignmentRows.length;

  const calendarRows = eventPageRows.length + eventSlideRows.length + eventAssignmentRows.length;
  summary.calendar_links =
    calendarRows > 0
      ? await writeCalendarLinks(prisma, targetClassroomId, {
          pages: eventPageRows,
          slides: eventSlideRows,
          assignments: eventAssignmentRows,
        })
      : 0;

  return summary;
}

/**
 * Point the target's student start page at the copy of the source page the
 * source's start page named (`sourcePageId`), once pages are copied. The
 * settings copy wrote the target the dashboard in its place, so the setting
 * never holds a source id.
 *
 * Only while the setting is still that dashboard value (one conditional
 * update keyed on the classroom and the value): an owner who has picked
 * another start page since keeps it. The copy is proven to be a page of the
 * target classroom first, as every map value is; when the page was not
 * copied, the setting stays the dashboard. Idempotent. Answers whether it
 * set the page.
 */
export async function placeStartPage({
  targetClassroomId,
  sourcePageId,
  pages,
}: {
  targetClassroomId: string;
  sourcePageId: string;
  pages: Readonly<Record<string, string>> | undefined;
}): Promise<boolean> {
  const prisma = getPrisma();
  const copies = await inTarget(pick(pages, sourcePageId), ids =>
    prisma.page.findMany({
      where: { id: { in: ids }, classroom_id: targetClassroomId },
      select: { id: true },
    })
  );
  const copyId = copies.get(sourcePageId);
  if (!copyId) return false;
  const { count } = await prisma.classroomSettings.updateMany({
    where: { classroom_id: targetClassroomId, default_student_page: DASHBOARD_START_PAGE },
    data: { default_student_page: `${START_PAGE_PREFIX}${copyId}` },
  });
  return count > 0;
}

/** Source id → target id maps the module order step reads; every map is optional. */
export interface ModuleOrderIdMaps {
  modules?: Readonly<Record<string, string>>;
  repositories?: Readonly<Record<string, string>>;
  quizzes?: Readonly<Record<string, string>>;
  forms?: Readonly<Record<string, string>>;
}

export interface ModuleOrderSummary {
  /** Target modules whose assignments this call put back in order. */
  modules: number;
  /** Assignment rows whose position it wrote. */
  assignments: number;
}

/** How long one module's reorder may run (Prisma's default is 5 s). */
const MODULE_ORDER_TX_TIMEOUT_MS = 30_000;

/**
 * A module's assignments in the order the Modules page and MCP `list_modules`
 * show them (`ASSIGNMENT_ORDER` in module.service.ts, `MODULE_ORDER` in
 * assignment.service.ts), with the id last so the order is total.
 */
const DISPLAY_ORDER = [
  { position: 'asc' },
  { student_deadline: { sort: 'asc', nulls: 'last' } },
  { title: 'asc' },
  { id: 'asc' },
] satisfies Prisma.AssignmentOrderByWithRelationInput[];

/**
 * Put each copied module's assignments back in the source module's order.
 *
 * The copiers place assignments as they run, by kind: the create request's
 * REPO copies at the column's default position (0), its quiz and FORM copies
 * after the module's last assignment, and the background modules phase's
 * QUIZ copies after those, so a module came out grouped by kind rather than
 * in its source order. This reorders every target module that is the
 * copy of a source module (`idMaps.modules`): the assignments matched to an
 * assignment of THAT source module (the same match `copyImportLinks` uses:
 * a REPO one by its repository's copy and title, a QUIZ one by its quiz's
 * copy, a FORM one by its form's copy) in the source's display order, then
 * every other assignment of the module in its current order.
 *
 * The source's display order (position, then deadline, then title) is the
 * key, not its raw position: a source module never rearranged by hand has
 * every row at one position and shows its deadline order, which the copy,
 * its deadlines stripped, could not reproduce from position alone.
 *
 * Only the target classroom is written: every map value is proven to be a row
 * of it first, and each module is locked by its id AND the target classroom
 * (the module row lock the reorder and move services take, so a hand reorder
 * waits for this and this for it). Positions become 0..n-1 in one
 * transaction per module, written only for the rows whose position changes;
 * a module already in that order, on strictly increasing positions, is not
 * written at all, so a second call writes nothing. Records no audit row (the
 * import's copies record none). Answers what it wrote.
 */
export async function orderImportedModuleAssignments({
  sourceClassroomId,
  targetClassroomId,
  idMaps,
  timeoutMs = MODULE_ORDER_TX_TIMEOUT_MS,
}: {
  sourceClassroomId: string;
  targetClassroomId: string;
  idMaps: ModuleOrderIdMaps;
  /**
   * Each module's transaction limit, Prisma's and its statements' (tests
   * shorten it).
   */
  timeoutMs?: number;
}): Promise<ModuleOrderSummary> {
  const prisma = getPrisma();
  const summary: ModuleOrderSummary = { modules: 0, assignments: 0 };
  const inTargetClass = { classroom_id: targetClassroomId };

  const modules = await inTarget(idMaps.modules, ids =>
    prisma.module.findMany({ where: { id: { in: ids }, ...inTargetClass }, select: { id: true } })
  );
  if (modules.size === 0) return summary;
  const [repositories, quizzes, forms] = [
    await inTarget(idMaps.repositories, ids =>
      prisma.repository.findMany({
        where: { id: { in: ids }, ...inTargetClass },
        select: { id: true },
      })
    ),
    await inTarget(idMaps.quizzes, ids =>
      prisma.quiz.findMany({ where: { id: { in: ids }, ...inTargetClass }, select: { id: true } })
    ),
    await inTarget(idMaps.forms, ids =>
      prisma.form.findMany({ where: { id: { in: ids }, ...inTargetClass }, select: { id: true } })
    ),
  ];

  // The source modules named by the map, read in the source classroom only,
  // each with its assignments in display order.
  const sourceModules = await prisma.module.findMany({
    where: { id: { in: [...modules.keys()] }, classroom_id: sourceClassroomId },
    select: {
      id: true,
      assignments: { orderBy: DISPLAY_ORDER, select: { id: true } },
    },
    orderBy: { id: 'asc' },
  });

  // A target module must be the copy of exactly one source module: a map
  // that sends two source modules to one target leaves no single order to
  // follow, and that module is left as it is.
  const sourcesOf = new Map<string, string[]>();
  for (const source of sourceModules) {
    const target = modules.get(source.id) as string;
    sourcesOf.set(target, [...(sourcesOf.get(target) ?? []), source.id]);
  }

  const counterparts = await assignmentCounterparts(prisma, {
    sourceClassroomId,
    targetClassroomId,
    sourceIds: sourceModules.flatMap(source => source.assignments.map(a => a.id)),
    repositories,
    quizzes,
    forms,
  });

  for (const source of sourceModules) {
    const targetModuleId = modules.get(source.id) as string;
    if ((sourcesOf.get(targetModuleId) ?? []).length !== 1) continue;
    // Target assignment → its source's rank in this source module. One
    // target per source by construction; the first (lowest) rank wins if a
    // target were ever named twice.
    const rank = new Map<string, number>();
    source.assignments.forEach((assignment, index) => {
      const target = counterparts.get(assignment.id);
      if (target && !rank.has(target)) rank.set(target, index);
    });
    if (rank.size === 0) continue;

    const written = await prisma.$transaction(
      async tx => {
        await limitStatements(tx, timeoutMs);
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM modules
          WHERE id = ${targetModuleId} AND classroom_id = ${targetClassroomId}
          FOR UPDATE
        `;
        if (locked.length === 0) return 0;
        const current = await tx.assignment.findMany({
          where: { module_id: targetModuleId },
          orderBy: DISPLAY_ORDER,
          select: { id: true, position: true },
        });
        const matched = current
          .filter(row => rank.has(row.id))
          .sort((a, b) => (rank.get(a.id) as number) - (rank.get(b.id) as number));
        const rest = current.filter(row => !rank.has(row.id));
        const wanted = [...matched, ...rest];

        const sameOrder = wanted.every((row, index) => row.id === current[index].id);
        const strictlyIncreasing = current.every(
          (row, index) => index === 0 || row.position > current[index - 1].position
        );
        if (sameOrder && strictlyIncreasing) return 0;

        let count = 0;
        for (const [index, row] of wanted.entries()) {
          if (row.position === index) continue;
          await tx.assignment.update({
            where: { id: row.id, module_id: targetModuleId },
            data: { position: index },
          });
          count += 1;
        }
        return count;
      },
      { timeout: timeoutMs }
    );
    if (written > 0) {
      summary.modules += 1;
      summary.assignments += written;
    }
  }
  return summary;
}

/** The one entry of `map` for `key`, as a map (empty when absent). */
const pick = (map: Readonly<Record<string, string>> | undefined, key: string) =>
  map && Object.hasOwn(map, key) ? { [key]: map[key] } : {};

/**
 * Source assignment → its counterpart in the target, for the source
 * assignments named (each proven to be in the source classroom through its
 * module). A REPO assignment's counterpart is the assignment of its title in
 * its repository's copy (unique per repository); a QUIZ assignment's is its
 * quiz copy's (one per quiz); a FORM assignment's is its form copy's (one per
 * form). Every candidate is read in the target classroom only.
 */
async function assignmentCounterparts(
  prisma: Db,
  {
    sourceClassroomId,
    targetClassroomId,
    sourceIds,
    repositories,
    quizzes,
    forms,
  }: {
    sourceClassroomId: string;
    targetClassroomId: string;
    sourceIds: string[];
    repositories: ReadonlyMap<string, string>;
    quizzes: ReadonlyMap<string, string>;
    forms: ReadonlyMap<string, string>;
  }
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (sourceIds.length === 0) return result;
  const sources = await prisma.assignment.findMany({
    where: { id: { in: sourceIds }, module: { classroom_id: sourceClassroomId } },
    select: {
      id: true,
      type: true,
      repository_id: true,
      title: true,
      quiz_id: true,
      form_id: true,
    },
  });

  const quizIds: string[] = [];
  const formIds: string[] = [];
  const repoIds: string[] = [];
  const titles: string[] = [];
  for (const source of sources) {
    if (source.type === 'QUIZ' && source.quiz_id && quizzes.has(source.quiz_id)) {
      quizIds.push(quizzes.get(source.quiz_id) as string);
    } else if (source.type === 'FORM' && source.form_id && forms.has(source.form_id)) {
      formIds.push(forms.get(source.form_id) as string);
    } else if (
      source.type === 'REPO' &&
      source.repository_id &&
      repositories.has(source.repository_id)
    ) {
      repoIds.push(repositories.get(source.repository_id) as string);
      titles.push(source.title);
    }
  }
  const or = [
    ...(quizIds.length > 0 ? [{ quiz_id: { in: unique(quizIds) } }] : []),
    ...(formIds.length > 0 ? [{ form_id: { in: unique(formIds) } }] : []),
    ...(repoIds.length > 0
      ? [{ type: 'REPO' as const, repository_id: { in: unique(repoIds) }, title: { in: titles } }]
      : []),
  ];
  if (or.length === 0) return result;
  const targets = await prisma.assignment.findMany({
    where: { module: { classroom_id: targetClassroomId }, OR: or },
    select: {
      id: true,
      type: true,
      repository_id: true,
      title: true,
      quiz_id: true,
      form_id: true,
    },
  });
  const byQuiz = new Map(targets.filter(t => t.quiz_id).map(t => [t.quiz_id as string, t.id]));
  const byForm = new Map(targets.filter(t => t.form_id).map(t => [t.form_id as string, t.id]));
  const repoKey = (repositoryId: string, title: string) => `${repositoryId}\u0000${title}`;
  const byRepoTitle = new Map(
    targets
      .filter(t => t.type === 'REPO' && t.repository_id)
      .map(t => [repoKey(t.repository_id as string, t.title), t.id])
  );

  for (const source of sources) {
    let id: string | undefined;
    if (source.type === 'QUIZ' && source.quiz_id) {
      const quiz = quizzes.get(source.quiz_id);
      id = quiz ? byQuiz.get(quiz) : undefined;
    } else if (source.type === 'FORM' && source.form_id) {
      const form = forms.get(source.form_id);
      id = form ? byForm.get(form) : undefined;
    } else if (source.type === 'REPO' && source.repository_id) {
      const repository = repositories.get(source.repository_id);
      id = repository ? byRepoTitle.get(repoKey(repository, source.title)) : undefined;
    }
    if (id) result.set(source.id, id);
  }
  return result;
}

interface CalendarLinkRow {
  id: string;
  event_id: string;
  occurrence_date: Date | null;
  order: number;
  featured: boolean;
  created_at: Date;
}

/**
 * Hold every statement of the caller's transaction to `ms`. Prisma checks its
 * own transaction timeout only between statements, so a statement waiting on
 * a lock (the event or module row lock these transactions take) would run on
 * past it; Postgres ends it at the limit, for this transaction only, as the
 * classroom delete does (`exampleClassroom.service.ts`).
 */
const limitStatements = async (tx: Prisma.TransactionClient, ms: number) => {
  await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(ms)}, true)`;
};

/** How long the calendar links' transaction may run (Prisma's default is 5 s). */
const CALENDAR_LINKS_TX_TIMEOUT_MS = 30_000;

/**
 * Write the calendar links in one transaction, under the target events' row
 * locks — the lock `calendar.updateEventLinks` takes, so a save of the same
 * event waits for this and this for it. Returns how many links it kept.
 *
 * The lock is also the existence check: an event of the target that is gone
 * by now (deleted since the settings copy made it) returns no row, and its
 * links are dropped rather than written against a missing event.
 *
 * At most one link across the three tables may carry the month view's star
 * for one (event, occurrence date). The source holds that rule and the copy
 * maps each table one-to-one, so the copied rows hold it too; a date that
 * already has a star in the target (a link someone starred there since) keeps
 * that one, and the copy comes without its star. The per-table partial
 * indexes would otherwise refuse the row, and `skipDuplicates` would drop it.
 */
export async function writeCalendarLinks(
  prisma: Db,
  targetClassroomId: string,
  rows: {
    pages: Array<CalendarLinkRow & { page_id: string }>;
    slides: Array<CalendarLinkRow & { slide_id: string }>;
    assignments: Array<CalendarLinkRow & { assignment_id: string }>;
  },
  { timeoutMs = CALENDAR_LINKS_TX_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<number> {
  const requested = unique(
    [...rows.pages, ...rows.slides, ...rows.assignments].map(row => row.event_id)
  );
  if (requested.length === 0) return 0;
  const bucket = (row: { event_id: string; occurrence_date: Date | null }) =>
    `${row.event_id}|${row.occurrence_date ? row.occurrence_date.toISOString() : ''}`;

  return prisma.$transaction(
    async tx => {
      await limitStatements(tx, timeoutMs);
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM calendar_events
        WHERE id = ANY(${requested}::text[]) AND classroom_id = ${targetClassroomId}
        ORDER BY id
        FOR UPDATE
      `;
      const live = new Set(locked.map(row => row.id));
      if (live.size === 0) return 0;
      const eventIds = [...live];
      const alive = <T extends CalendarLinkRow>(list: T[]) =>
        list.filter(row => live.has(row.event_id));
      const starredWhere = { event_id: { in: eventIds }, featured: true };
      const starredSelect = { id: true, event_id: true, occurrence_date: true } as const;
      // Sequential: one interactive transaction, one connection.
      const starred = [
        ...(await tx.calendarEventPageLink.findMany({
          where: starredWhere,
          select: starredSelect,
        })),
        ...(await tx.calendarEventSlideLink.findMany({
          where: starredWhere,
          select: starredSelect,
        })),
        ...(await tx.calendarEventAssignmentLink.findMany({
          where: starredWhere,
          select: starredSelect,
        })),
      ];
      // A star already on one of OUR rows is that row's: it is skipped as a
      // duplicate below, and claims its date like any other.
      const taken = new Set(starred.map(bucket));
      const star = <T extends CalendarLinkRow>(row: T): T => {
        if (!row.featured) return row;
        if (taken.has(bucket(row))) return { ...row, featured: false };
        taken.add(bucket(row));
        return row;
      };
      const pages = alive(rows.pages).map(star);
      const slides = alive(rows.slides).map(star);
      const assignments = alive(rows.assignments).map(star);
      if (pages.length > 0) {
        await tx.calendarEventPageLink.createMany({ data: pages, skipDuplicates: true });
      }
      if (slides.length > 0) {
        await tx.calendarEventSlideLink.createMany({ data: slides, skipDuplicates: true });
      }
      if (assignments.length > 0) {
        await tx.calendarEventAssignmentLink.createMany({
          data: assignments,
          skipDuplicates: true,
        });
      }
      return pages.length + slides.length + assignments.length;
    },
    { timeout: timeoutMs }
  );
}

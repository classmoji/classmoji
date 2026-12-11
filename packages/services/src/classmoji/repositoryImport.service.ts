import { randomUUID } from 'node:crypto';
import getPrisma from '@classmoji/database';
import {
  importBringsQuiz,
  mirroredQuizStatus,
  mirroredQuizWeight,
  titleToIdentifier,
} from '@classmoji/utils';
import type { Prisma } from '@classmoji/database/client';

export type RepositoryImportClient = Prisma.TransactionClient | ReturnType<typeof getPrisma>;

type SourceAssignmentWithLegacyFields = Prisma.AssignmentGetPayload<Record<string, never>> & {
  branch?: string | null;
  workflow_file?: string | null;
};

/**
 * Fire-and-forget progress. Progress reporting must never fail (or slow) an
 * import, so the result is deliberately not awaited and every error is
 * swallowed — including a synchronous throw from a bad callback.
 */
function emitProgress<T>(
  onProgress: ((update: T) => void | Promise<void>) | undefined,
  update: T
): void {
  if (!onProgress) return;
  try {
    void Promise.resolve(onProgress(update)).catch(() => {});
  } catch {
    // ignore
  }
}

/**
 * Clone or find an existing tag in the target classroom
 * @param {string} sourceTagId - Source tag ID
 * @param {string} targetClassroomId - Target classroom ID
 * @param {Object} [tx] - Optional Prisma transaction client
 * @returns {Promise<Object>} - The cloned or existing tag
 */
export const cloneTag = async (
  sourceTagId: string,
  targetClassroomId: string,
  tx: RepositoryImportClient = getPrisma()
) => {
  const sourceTag = await tx.tag.findUnique({
    where: { id: sourceTagId },
  });

  if (!sourceTag) {
    throw new Error(`Source tag not found: ${sourceTagId}`);
  }

  // Check if tag with same name already exists in target classroom
  const existingTag = await tx.tag.findUnique({
    where: {
      classroom_id_name: {
        classroom_id: targetClassroomId,
        name: sourceTag.name,
      },
    },
  });

  if (existingTag) {
    return existingTag;
  }

  // Create new tag with same name
  return tx.tag.create({
    data: {
      classroom_id: targetClassroomId,
      name: sourceTag.name,
    },
  });
};

/**
 * Clone an assignment to a target repository
 * @param {string} sourceAssignmentId - Source assignment ID
 * @param {string} targetRepositoryId - Target repository ID
 * @param {Object} [options] - Clone options
 * @param {boolean} [options.stripDeadlines=true] - Remove deadline fields
 * @param {Object} [tx] - Optional Prisma transaction client
 * @returns {Promise<Object>} - The cloned assignment
 */
export const cloneAssignment = async (
  sourceAssignmentId: string,
  targetRepositoryId: string,
  targetModuleId: string,
  options: { stripDeadlines?: boolean } = {},
  tx: RepositoryImportClient = getPrisma()
) => {
  const { stripDeadlines = true } = options;

  const sourceAssignment = (await tx.assignment.findUnique({
    where: { id: sourceAssignmentId },
  })) as SourceAssignmentWithLegacyFields | null;

  if (!sourceAssignment) {
    throw new Error(`Source assignment not found: ${sourceAssignmentId}`);
  }

  const assignmentCreateData: unknown = {
    module_id: targetModuleId,
    type: 'REPO',
    // How it is submitted and where its feedback goes, as in the source (a
    // pair the source already holds valid together).
    submission_mode: sourceAssignment.submission_mode,
    feedback_place: sourceAssignment.feedback_place,
    repository_id: targetRepositoryId,
    title: sourceAssignment.title,
    // The source's, as every other import of an assignment keeps it (a slug
    // is set once, at creation; nothing makes it unique). A source with none
    // gives none.
    slug: sourceAssignment.slug,
    weight: sourceAssignment.weight,
    is_extra_credit: sourceAssignment.is_extra_credit,
    is_published: false,
    description: sourceAssignment.description || '',
    // Its own price, or empty to follow the target classroom's default.
    tokens_per_hour: sourceAssignment.tokens_per_hour ?? null,
    branch: sourceAssignment.branch,
    workflow_file: sourceAssignment.workflow_file,
    // Conditionally strip deadlines
    student_deadline: stripDeadlines ? null : sourceAssignment.student_deadline,
    grader_deadline: stripDeadlines ? null : sourceAssignment.grader_deadline,
    release_at: stripDeadlines ? null : sourceAssignment.release_at,
    grades_released: false,
  };
  // TODO: narrow further once legacy assignment fields are aligned with the generated Prisma schema.
  return tx.assignment.create({
    data: assignmentCreateData as Prisma.AssignmentUncheckedCreateInput,
  });
};

/**
 * Clone a quiz to a target classroom/repository
 * @param {string} sourceQuizId - Source quiz ID
 * @param {string} targetClassroomId - Target classroom ID
 * @param {string|null} targetRepositoryId - Target repository ID (optional)
 * @param {Object} [options] - Clone options
 * @param {boolean} [options.setDraft=true] - Set status to DRAFT
 * @param {boolean} [options.stripDeadlines=true] - Remove due_date
 * @param {Object} [tx] - Optional Prisma transaction client
 * @returns {Promise<Object>} - The cloned quiz
 */
export const cloneQuiz = async (
  sourceQuizId: string,
  targetClassroomId: string,
  targetRepositoryId: string | null,
  options: { setDraft?: boolean; stripDeadlines?: boolean } = {},
  tx: RepositoryImportClient = getPrisma()
) => {
  const { setDraft = true, stripDeadlines = true } = options;

  const sourceQuiz = await tx.quiz.findUnique({
    where: { id: sourceQuizId },
  });

  if (!sourceQuiz) {
    throw new Error(`Source quiz not found: ${sourceQuizId}`);
  }

  // Source material links are not cloned here: they name the source
  // classroom's page and slide ids. A classroom import copies them once both
  // ends exist in the target (importLinks.service).
  return tx.quiz.create({
    data: quizCopyData(sourceQuiz, targetClassroomId, targetRepositoryId, {
      setDraft,
      stripDeadlines,
    }),
  });
};

/**
 * The columns an imported quiz is written with: its source's, in the target
 * classroom and repository (or none), a draft unless `setDraft` is false,
 * with no due date when `stripDeadlines`. The one list `cloneQuiz` and
 * `copyQuizzesInNoModule` share.
 */
function quizCopyData(
  sourceQuiz: Prisma.QuizGetPayload<Record<string, never>>,
  targetClassroomId: string,
  targetRepositoryId: string | null,
  { setDraft, stripDeadlines }: { setDraft: boolean; stripDeadlines: boolean }
) {
  return {
    classroom_id: targetClassroomId,
    repository_id: targetRepositoryId,
    name: sourceQuiz.name,
    system_prompt: sourceQuiz.system_prompt,
    rubric_prompt: sourceQuiz.rubric_prompt,
    weight: sourceQuiz.weight,
    question_count: sourceQuiz.question_count,
    difficulty_level: sourceQuiz.difficulty_level,
    subject: sourceQuiz.subject,
    include_code_context: sourceQuiz.include_code_context,
    course_search_enabled: sourceQuiz.course_search_enabled,
    excluded_paths: sourceQuiz.excluded_paths ?? [],
    code_sandbox_enabled: sourceQuiz.code_sandbox_enabled,
    hint_cost: sourceQuiz.hint_cost,
    max_answers: sourceQuiz.max_answers,
    grading_strategy: sourceQuiz.grading_strategy,
    max_attempts: sourceQuiz.max_attempts,
    // Conditionally set status and deadline
    status: setDraft ? ('DRAFT' as const) : sourceQuiz.status,
    due_date: stripDeadlines ? null : sourceQuiz.due_date,
  };
}

/**
 * The entries of a source → target repository map whose target is a
 * repository of the target classroom. Anything else (a stale or wrong map
 * entry) is dropped, so a copied quiz never names a repository outside its
 * classroom, let alone a source id.
 */
export const repositoryCopiesInTarget = async (
  map: Readonly<Record<string, string>> | undefined,
  targetClassroomId: string,
  tx: RepositoryImportClient = getPrisma()
): Promise<Record<string, string>> => {
  const entries = Object.entries(map ?? {}).filter(
    ([source, target]) => typeof source === 'string' && typeof target === 'string'
  );
  if (entries.length === 0) return {};
  const found = new Set(
    (
      await tx.repository.findMany({
        where: {
          id: { in: [...new Set(entries.map(([, target]) => target))] },
          classroom_id: targetClassroomId,
        },
        select: { id: true },
      })
    ).map(row => row.id)
  );
  return Object.fromEntries(entries.filter(([, target]) => found.has(target)));
};

/**
 * Copy the source classroom's quizzes that sit in no module: a quiz with no
 * assignment (one made before quizzes became assignments and never placed,
 * or one an earlier import brought with its repository). Each comes across
 * as `cloneQuiz` writes it (a draft, no due date unless `stripDeadlines` is
 * false), with no assignment: it was in no module, and lands in none.
 *
 * Which: the modules phase's rule (`importBringsQuiz`): every one except the
 * quizzes of a repository picked WITHOUT its quizzes
 * (`declinedRepositoryIds`), and except those the repository copy already
 * brought (`alreadyCopied`, its quiz map). Each lands on its repository's
 * copy (`repositoryCopies`, proven to be in the target classroom) when there
 * is one, else on no repository: a repository not picked, or whose copy
 * failed.
 *
 * Two reads and one `createMany`, with the ids chosen here so the map is
 * known without reading the rows back.
 */
export const copyQuizzesInNoModule = async ({
  sourceClassroomId,
  targetClassroomId,
  declinedRepositoryIds,
  repositoryCopies,
  alreadyCopied,
  stripDeadlines = true,
}: {
  sourceClassroomId: string;
  targetClassroomId: string;
  declinedRepositoryIds: readonly string[];
  repositoryCopies: Readonly<Record<string, string>>;
  alreadyCopied: Readonly<Record<string, string>>;
  stripDeadlines?: boolean;
}): Promise<{ quizzes: number; idMap: Record<string, string> }> => {
  const copied = Object.keys(alreadyCopied);
  const declined = new Set(declinedRepositoryIds);
  const sourceQuizzes = (
    await getPrisma().quiz.findMany({
      where: {
        classroom_id: sourceClassroomId,
        assignment: { is: null },
        ...(copied.length > 0 ? { id: { notIn: copied } } : {}),
      },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    })
  ).filter(quiz => importBringsQuiz(quiz.repository_id, declined));
  if (sourceQuizzes.length === 0) return { quizzes: 0, idMap: {} };
  const copies = await repositoryCopiesInTarget(repositoryCopies, targetClassroomId);

  const idMap: Record<string, string> = {};
  const data = sourceQuizzes.map(quiz => {
    const id = randomUUID();
    idMap[quiz.id] = id;
    const repositoryId = quiz.repository_id ? (copies[quiz.repository_id] ?? null) : null;
    return {
      id,
      ...quizCopyData(quiz, targetClassroomId, repositoryId, { setDraft: true, stripDeadlines }),
    };
  });
  const { count } = await getPrisma().quiz.createMany({ data });
  return { quizzes: count, idMap };
};

/**
 * What an import copies from a source quiz's assignment: its module (to find
 * the target classroom's counterpart), its schedule and its weight.
 */
export const SOURCE_QUIZ_ASSIGNMENT_SELECT = {
  slug: true,
  weight: true,
  is_extra_credit: true,
  tokens_per_hour: true,
  student_deadline: true,
  release_at: true,
  closes_at: true,
  module: { select: { id: true, title: true, slug: true, description: true, position: true } },
} satisfies Prisma.AssignmentSelect;

export type SourceQuizAssignment = Prisma.AssignmentGetPayload<{
  select: typeof SOURCE_QUIZ_ASSIGNMENT_SELECT;
}>;

/**
 * Give an imported quiz its assignment in the target module: the source
 * assignment's weight, extra credit and tokens per hour, its Opens, due and
 * close dates unless stripped, appended to the module, and unpublished
 * (importing never publishes anything). The title is the quiz's name. The
 * quiz's own due date, weight and status are written to agree with it, as
 * every quiz save does.
 *
 * A quiz has at most one assignment, so a target quiz that already has one
 * (made by the other import path, or by an earlier try of this one) is left
 * as it is: nothing is written and null is returned.
 */
export const cloneQuizAssignment = async (
  source: SourceQuizAssignment,
  target: { quizId: string; name: string },
  targetModuleId: string,
  options: { stripDeadlines?: boolean } = {},
  tx: RepositoryImportClient = getPrisma()
) => {
  const { stripDeadlines = true } = options;
  const existing = await tx.assignment.findUnique({
    where: { quiz_id: target.quizId },
    select: { id: true },
  });
  if (existing) return null;

  const last = await tx.assignment.findFirst({
    where: { module_id: targetModuleId },
    orderBy: { position: 'desc' },
    select: { position: true },
  });
  const assignment = await tx.assignment.create({
    data: {
      module_id: targetModuleId,
      type: 'QUIZ',
      quiz_id: target.quizId,
      title: target.name,
      // The source assignment's slug; one that has none gets the title's, as
      // creating an assignment does.
      slug: source.slug ?? titleToIdentifier(target.name),
      position: last ? last.position + 1 : 0,
      weight: source.weight,
      is_extra_credit: source.is_extra_credit,
      tokens_per_hour: source.tokens_per_hour,
      is_published: false,
      student_deadline: stripDeadlines ? null : source.student_deadline,
      release_at: stripDeadlines ? null : source.release_at,
      closes_at: stripDeadlines ? null : source.closes_at,
    },
  });
  await tx.quiz.update({
    where: { id: target.quizId },
    data: {
      due_date: assignment.student_deadline,
      weight: mirroredQuizWeight(assignment.weight),
      status: mirroredQuizStatus(assignment, new Date()),
    },
  });
  return assignment;
};

/**
 * Find or create the target classroom's counterpart of a source module, by
 * title. Position/description are copied on create; an existing module of the
 * same title is reused so repeated imports do not multiply modules. Created
 * unpublished: importing never publishes anything by itself.
 */
export const ensureTargetModule = async (
  sourceModule: {
    title: string;
    slug: string | null;
    description: string | null;
    position: number;
  },
  targetClassroomId: string,
  tx: RepositoryImportClient = getPrisma()
) => {
  return tx.module.upsert({
    where: { classroom_id_title: { classroom_id: targetClassroomId, title: sourceModule.title } },
    create: {
      classroom_id: targetClassroomId,
      title: sourceModule.title,
      slug: sourceModule.slug,
      description: sourceModule.description,
      position: sourceModule.position,
      is_published: false,
    },
    update: {},
    select: { id: true },
  });
};

/**
 * Clone a repository to a target classroom
 * @param {string} sourceRepositoryId - Source repository ID
 * @param {string} targetClassroomId - Target classroom ID
 * @param {Object} [options] - Clone options
 * @param {boolean} [options.includeAssignments=true] - Clone assignments
 * @param {boolean} [options.includeQuizzes=false] - Clone quizzes
 * @param {boolean} [options.stripDeadlines=true] - Remove deadline fields
 * @param {Object} [tx] - Optional Prisma transaction client
 * @returns {Promise<Object>} - The cloned repository with relations
 */
export const cloneModule = async (
  sourceRepositoryId: string,
  targetClassroomId: string,
  options: {
    includeAssignments?: boolean;
    includeQuizzes?: boolean;
    stripDeadlines?: boolean;
    /** Module in the target classroom for the cloned assignments. Created from each source assignment's module when omitted. */
    targetModuleId?: string;
  } = {},
  tx: RepositoryImportClient = getPrisma()
) => {
  const { includeAssignments = true, includeQuizzes = false, stripDeadlines = true } = options;

  const sourceModule = await tx.repository.findUnique({
    where: { id: sourceRepositoryId },
    include: {
      assignments: { include: { module: true } },
      quizzes: { include: { assignment: { select: SOURCE_QUIZ_ASSIGNMENT_SELECT } } },
      tag: true,
    },
  });

  if (!sourceModule) {
    throw new Error(`Source repository not found: ${sourceRepositoryId}`);
  }

  // Handle tag for GROUP repositories
  let targetTagId = null;
  if (sourceModule.type === 'GROUP' && sourceModule.tag_id) {
    const clonedTag = await cloneTag(sourceModule.tag_id, targetClassroomId, tx);
    targetTagId = clonedTag.id;
  }

  // A repository has no module; its assignments do. Reuse the caller's target
  // module, or find/create the target classroom's counterpart of each source
  // assignment's module by title.
  const moduleIdMap: Record<string, string> = {};
  const targetModuleFor = async (sourceAssignmentModule: {
    id: string;
    title: string;
    slug: string | null;
    description: string | null;
    position: number;
  }) => {
    if (options.targetModuleId) return options.targetModuleId;
    if (!moduleIdMap[sourceAssignmentModule.id]) {
      moduleIdMap[sourceAssignmentModule.id] = (
        await ensureTargetModule(sourceAssignmentModule, targetClassroomId, tx)
      ).id;
    }
    return moduleIdMap[sourceAssignmentModule.id];
  };

  // Create the repository
  const newModule = await tx.repository.create({
    data: {
      classroom_id: targetClassroomId,
      title: titleToIdentifier(sourceModule.title),
      slug: sourceModule.slug,
      template: sourceModule.template,
      description: sourceModule.description,
      is_published: false,
      type: sourceModule.type,
      tag_id: targetTagId,
      team_formation_mode: sourceModule.team_formation_mode,
      team_formation_deadline: sourceModule.team_formation_deadline,
      max_team_size: sourceModule.max_team_size,
      project_template_id: sourceModule.project_template_id,
      project_template_title: sourceModule.project_template_title,
    },
  });

  const results: {
    repository: typeof newModule;
    assignments: Awaited<ReturnType<typeof cloneAssignment>>[];
    quizzes: Awaited<ReturnType<typeof cloneQuiz>>[];
    idMaps: {
      repositories: Record<string, string>;
      quizzes: Record<string, string>;
      modules: Record<string, string>;
    };
  } = {
    repository: newModule,
    assignments: [],
    quizzes: [],
    idMaps: {
      // Source repository id → newly cloned repository id.
      repositories: { [sourceRepositoryId]: newModule.id },
      quizzes: {},
      // Source module id → the target module its cloned assignments landed in.
      modules: moduleIdMap,
    },
  };

  // Clone assignments
  if (includeAssignments && sourceModule.assignments.length > 0) {
    for (const assignment of sourceModule.assignments) {
      const targetModuleId = await targetModuleFor(assignment.module);
      if (options.targetModuleId) moduleIdMap[assignment.module.id] = options.targetModuleId;
      const clonedAssignment = await cloneAssignment(
        assignment.id,
        newModule.id,
        targetModuleId,
        { stripDeadlines },
        tx
      );
      results.assignments.push(clonedAssignment);
    }
  }

  // Clone quizzes. A quiz placed in a module (it has an assignment) gets its
  // assignment here, ONCE, in the target counterpart of its module; the
  // modules phase of a classroom import skips a quiz that already has one. A
  // source quiz in no module lands in no module.
  if (includeQuizzes && sourceModule.quizzes.length > 0) {
    for (const quiz of sourceModule.quizzes) {
      const clonedQuiz = await cloneQuiz(
        quiz.id,
        targetClassroomId,
        newModule.id,
        { setDraft: true, stripDeadlines },
        tx
      );
      results.quizzes.push(clonedQuiz);
      results.idMaps.quizzes[quiz.id] = clonedQuiz.id;
      if (quiz.assignment) {
        const targetModuleId = await targetModuleFor(quiz.assignment.module);
        if (options.targetModuleId) moduleIdMap[quiz.assignment.module.id] = options.targetModuleId;
        await cloneQuizAssignment(
          quiz.assignment,
          { quizId: clonedQuiz.id, name: clonedQuiz.name },
          targetModuleId,
          { stripDeadlines },
          tx
        );
      }
    }
  }

  return results;
};

/**
 * Clone multiple repositories with their relations (high-level orchestrator)
 * @param {string} targetClassroomId - Target classroom ID
 * @param {Object[]} moduleConfigs - Array of repository configurations
 * @param {string} moduleConfigs[].id - Source repository ID
 * @param {boolean} [moduleConfigs[].includeQuizzes=false] - Include quizzes
 * @param {Object} [options] - Global options
 * @param {boolean} [options.stripDeadlines=true] - Remove deadline fields
 * @param {Function} [options.onProgress] - Per-repository progress callback
 * @returns {Promise<Object>} - Summary of cloned items
 */
export const cloneModulesWithRelations = async (
  targetClassroomId: string,
  moduleConfigs: Array<{ id: string; includeQuizzes?: boolean }>,
  options: {
    stripDeadlines?: boolean;
    onProgress?: (update: { done: number; total: number }) => void | Promise<void>;
  } = {}
) => {
  const { stripDeadlines = true, onProgress } = options;

  return getPrisma().$transaction(async tx => {
    const results: {
      repositories: Awaited<ReturnType<typeof cloneModule>>['repository'][];
      assignments: Awaited<ReturnType<typeof cloneAssignment>>[];
      quizzes: Awaited<ReturnType<typeof cloneQuiz>>[];
      tags: Prisma.TagUncheckedCreateInput[];
      idMaps: {
        repositories: Record<string, string>;
        quizzes: Record<string, string>;
        modules: Record<string, string>;
      };
    } = {
      repositories: [],
      assignments: [],
      quizzes: [],
      tags: [],
      idMaps: {
        repositories: {},
        quizzes: {},
        modules: {},
      },
    };

    // CONSTRAINT: this loop runs INSIDE an interactive transaction. The callback
    // must never touch `tx` and is never awaited — awaiting a DB write here
    // would stretch the transaction window and risk a transaction timeout, so
    // progress is fire-and-forget (see emitProgress). Progress reported for
    // repositories that later ROLL BACK is acceptable: the caller marks the
    // whole phase failed on error, which supersedes any count it had shown.
    const total = moduleConfigs.length;
    emitProgress(onProgress, { done: 0, total });

    for (const [index, config] of moduleConfigs.entries()) {
      const cloneResult = await cloneModule(
        config.id,
        targetClassroomId,
        {
          includeAssignments: true,
          // `=== true`, the one reading of it (`parseImportRequest`, `planImport`).
          includeQuizzes: config.includeQuizzes === true,
          stripDeadlines,
        },
        tx
      );

      results.repositories.push(cloneResult.repository);
      results.assignments.push(...cloneResult.assignments);
      results.quizzes.push(...cloneResult.quizzes);
      Object.assign(results.idMaps.repositories, cloneResult.idMaps.repositories);
      Object.assign(results.idMaps.quizzes, cloneResult.idMaps.quizzes);
      Object.assign(results.idMaps.modules, cloneResult.idMaps.modules);
      emitProgress(onProgress, { done: index + 1, total });
    }

    return results;
  });
};

/**
 * Get repositories from a classroom with counts for import preview
 * @param {string} classroomId - Classroom ID
 * @returns {Promise<Object[]>} - Modules with relation counts
 */
export const getModulesForImport = async (classroomId: string) => {
  return getPrisma().repository.findMany({
    where: { classroom_id: classroomId },
    select: {
      id: true,
      title: true,
      template: true,
      type: true,
      _count: {
        select: {
          assignments: true,
          quizzes: true,
        },
      },
    },
    orderBy: { title: 'asc' },
  });
};

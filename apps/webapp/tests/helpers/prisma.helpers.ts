import getPrisma from '@classmoji/database';
import { parseFormDefinition } from '@classmoji/services/form-contract';
import { getDevContext } from './env.helpers';

/**
 * Prisma client for test setup/teardown.
 * Uses DATABASE_URL from .dev-context if process.env.DATABASE_URL isn't already set.
 *
 * Tests should inject their own data through this client and clean up after themselves
 * rather than relying on whatever the seed left behind.
 */
let cached: ReturnType<typeof getPrisma> | null = null;

export function getTestPrisma(): ReturnType<typeof getPrisma> {
  if (!process.env.DATABASE_URL) {
    const ctx = getDevContext();
    if (ctx.databaseUrl) process.env.DATABASE_URL = ctx.databaseUrl;
  }
  if (!cached) {
    cached = getPrisma();
  }
  return cached;
}

/**
 * Find the User row matching a TestUser login. Throws if not present —
 * tests assume the configured GitHub user has been onboarded into the dev DB.
 *
 * Git identity (including `login`) lives on `Account`, never on `User`
 * (see AGENTS.md "Git providers"), so this goes through the Github account
 * row — the same lookup `test-login`'s own `?as=<username>` path uses — never
 * a (nonexistent) `User.login` column.
 */
export async function getUserByLogin(
  login: string
): Promise<{ id: string; login: string; name: string | null }> {
  const prisma = getTestPrisma();
  const account = await prisma.account.findFirst({
    where: { provider_id: 'github', username: login },
    include: { user: true },
  });
  if (!account?.user) {
    throw new Error(
      `Test user '${login}' not found in database. Run \`npm run db:seed\` or sign in once.`
    );
  }
  return { id: account.user.id, login: account.username ?? login, name: account.user.name };
}

/**
 * Find the Classroom row matching a slug. Throws if not present.
 */
export async function getClassroomBySlug(
  slug: string
): Promise<{ id: string; slug: string; name: string }> {
  const prisma = getTestPrisma();
  const classroom = await prisma.classroom.findFirst({ where: { slug } });
  if (!classroom) {
    throw new Error(`Classroom '${slug}' not found. Run \`npm run db:seed\`.`);
  }
  return classroom;
}

// Assignment / Repository helpers.
// A Repository maps to the `repositories` table and owns Assignment rows.
// A student "submission" is a GitRepoAssignment row whose `status` is CLOSED.

/**
 * Read a Repository row by classroom + title.
 * Returns null when absent so callers can assert creation/deletion.
 */
export async function getRepositoryByTitle(
  classroomId: string,
  title: string
): Promise<{ id: string; title: string; is_published: boolean } | null> {
  const prisma = getTestPrisma();
  return prisma.repository.findUnique({
    where: { classroom_id_title: { classroom_id: classroomId, title } },
    select: { id: true, title: true, is_published: true },
  });
}

/**
 * Find or create the Module a seeded assignment lives in. Every assignment
 * belongs to exactly one module, so every seeder that creates one goes
 * through here. Defaults to one shared, published module per classroom.
 */
export async function ensureSeedModule(
  classroomId: string,
  title = 'QA Seed Module'
): Promise<{ moduleId: string }> {
  const prisma = getTestPrisma();
  const module = await prisma.module.upsert({
    where: { classroom_id_title: { classroom_id: classroomId, title } },
    update: {},
    create: {
      classroom_id: classroomId,
      title,
      slug: title.toLowerCase().replace(/\s+/g, '-'),
      is_published: true,
    },
    select: { id: true },
  });
  return { moduleId: module.id };
}

/**
 * Read the `is_published` flag for a Repository by id. Throws if missing.
 */
export async function getRepositoryPublishedState(id: string): Promise<boolean> {
  const prisma = getTestPrisma();
  const repo = await prisma.repository.findUnique({
    where: { id },
    select: { is_published: true },
  });
  if (!repo) throw new Error(`Repository '${id}' not found in database.`);
  return repo.is_published;
}

export interface SeededRepository {
  repositoryId: string;
  moduleId: string;
  title: string;
  assignmentId: string;
  assignmentTitle: string;
}

/**
 * Create a self-contained Repository + Assignment for a classroom so a spec
 * can drive publish/unpublish/edit/delete against known rows. Idempotent:
 * deletes any prior row with the same title first (cascades to assignments).
 */
export async function seedRepositoryWithAssignment(
  classroomId: string,
  title: string,
  options: {
    isPublished?: boolean;
    /** Grading weight of the seeded ASSIGNMENT (weight lives on assignments now). */
    weight?: number;
    assignmentTitle?: string;
    moduleId?: string;
  } = {}
): Promise<SeededRepository> {
  const prisma = getTestPrisma();
  const { isPublished = true, weight = 5, assignmentTitle = `${title} Part 1` } = options;
  const moduleId = options.moduleId ?? (await ensureSeedModule(classroomId)).moduleId;

  await prisma.repository
    .delete({ where: { classroom_id_title: { classroom_id: classroomId, title } } })
    .catch(() => undefined);

  const repository = await prisma.repository.create({
    data: {
      classroom_id: classroomId,
      title,
      slug: title,
      template: 'dev-org/test-template',
      type: 'INDIVIDUAL',
      is_published: isPublished,
      assignments: {
        create: [
          {
            module_id: moduleId,
            type: 'REPO',
            title: assignmentTitle,
            slug: assignmentTitle.toLowerCase().replace(/\s+/g, '-'),
            weight,
            is_published: isPublished,
          },
        ],
      },
    },
    include: { assignments: true },
  });

  return {
    repositoryId: repository.id,
    moduleId,
    title: repository.title,
    assignmentId: repository.assignments[0].id,
    assignmentTitle: repository.assignments[0].title,
  };
}

/** Read an Assignment's grading fields by id. Returns null when absent. */
export async function getAssignmentById(
  id: string
): Promise<{ id: string; title: string; weight: number; is_extra_credit: boolean } | null> {
  const prisma = getTestPrisma();
  return prisma.assignment.findUnique({
    where: { id },
    select: { id: true, title: true, weight: true, is_extra_credit: true },
  });
}

/**
 * Remove a Repository (and its cascading assignments / git repos) by id.
 * Safe to call in cleanup even if already deleted.
 */
export async function deleteRepositoryById(id: string): Promise<void> {
  const prisma = getTestPrisma();
  await prisma.repository.delete({ where: { id } }).catch(() => undefined);
}

export interface SeededStudentSubmission extends SeededRepository {
  gitRepoId: string;
  gitRepoAssignmentId: string;
}

/**
 * Seed a published Repository + Assignment plus a GitRepo and a
 * GitRepoAssignment owned by `studentId`, so the student `assignments` page
 * has a real row to render and a spec can assert submission status in the DB.
 *
 * `status` controls whether the submission shows as "Submitted" (CLOSED) or
 * "Not submitted" (OPEN) on the student page. `submissionMode` picks how the
 * student submits: ISSUE (the row is a GitHub issue) or REPO (a push is the
 * submission; the row carries no issue).
 */
export async function seedStudentSubmission(
  classroomId: string,
  studentId: string,
  title: string,
  options: {
    status?: 'OPEN' | 'CLOSED';
    gradesReleased?: boolean;
    moduleId?: string;
    submissionMode?: 'ISSUE' | 'REPO';
  } = {}
): Promise<SeededStudentSubmission> {
  const prisma = getTestPrisma();
  const { status = 'OPEN', gradesReleased = false, submissionMode = 'ISSUE' } = options;
  const moduleId = options.moduleId ?? (await ensureSeedModule(classroomId)).moduleId;

  await prisma.repository
    .delete({ where: { classroom_id_title: { classroom_id: classroomId, title } } })
    .catch(() => undefined);

  const repository = await prisma.repository.create({
    data: {
      classroom_id: classroomId,
      title,
      slug: title,
      template: 'dev-org/test-template',
      type: 'INDIVIDUAL',
      is_published: true,
      assignments: {
        create: [
          {
            module_id: moduleId,
            type: 'REPO',
            submission_mode: submissionMode,
            title: `${title} Assignment`,
            slug: `${title}-assignment`,
            weight: 5,
            is_published: true,
            grades_released: gradesReleased,
          },
        ],
      },
    },
    include: { assignments: true },
  });

  const assignment = repository.assignments[0];
  const uniqueSuffix = `${title}-${Date.now()}`;

  const gitRepo = await prisma.gitRepo.create({
    data: {
      classroom_id: classroomId,
      repository_id: repository.id,
      provider: 'GITHUB',
      provider_id: `test-repo-${uniqueSuffix}`,
      name: `${title}-repo`,
      student_id: studentId,
    },
  });

  const gitRepoAssignment = await prisma.gitRepoAssignment.create({
    data: {
      git_repo_id: gitRepo.id,
      assignment_id: assignment.id,
      provider: 'GITHUB',
      // A REPO-mode submission has no issue behind it.
      ...(submissionMode === 'ISSUE'
        ? { provider_id: `test-issue-${uniqueSuffix}`, provider_issue_number: 9001 }
        : {}),
      status,
      ...(status === 'CLOSED' ? { closed_at: new Date() } : {}),
    },
  });

  return {
    repositoryId: repository.id,
    moduleId,
    title: repository.title,
    assignmentId: assignment.id,
    assignmentTitle: assignment.title,
    gitRepoId: gitRepo.id,
    gitRepoAssignmentId: gitRepoAssignment.id,
  };
}

/**
 * Read a GitRepoAssignment's status by id. Throws if missing. Lets a spec
 * assert that a (re)submission flipped the row's status in the DB.
 */
export async function getSubmissionStatus(gitRepoAssignmentId: string): Promise<'OPEN' | 'CLOSED'> {
  const prisma = getTestPrisma();
  const row = await prisma.gitRepoAssignment.findUnique({
    where: { id: gitRepoAssignmentId },
    select: { status: true },
  });
  if (!row) throw new Error(`GitRepoAssignment '${gitRepoAssignmentId}' not found.`);
  return row.status as 'OPEN' | 'CLOSED';
}

/**
 * Force a submission's status in the DB (used to model a student re-submitting
 * via GitHub, which the webapp surfaces but does not itself mutate). CLOSED
 * also stamps the submission time (the issue close, or in REPO mode the push
 * the webhook would have recorded); OPEN clears it.
 */
export async function setSubmissionStatus(
  gitRepoAssignmentId: string,
  status: 'OPEN' | 'CLOSED',
  closedAt: Date = new Date()
): Promise<void> {
  const prisma = getTestPrisma();
  await prisma.gitRepoAssignment.update({
    where: { id: gitRepoAssignmentId },
    data: { status, closed_at: status === 'CLOSED' ? closedAt : null },
  });
}

// Grading helpers.
// A "grade" is an emoji row in the `assignment_grades` table, keyed by
// git_repo_assignment_id.

/**
 * Ensure the classroom has at least one emoji mapping so the EmojiGrader popover
 * renders a clickable button. Returns the emoji that is guaranteed to exist.
 * Idempotent via upsert on the (classroom_id, emoji) unique constraint.
 */
export async function ensureEmojiMapping(
  classroomId: string,
  emoji = '⭐',
  grade = 100
): Promise<string> {
  const prisma = getTestPrisma();
  await prisma.emojiMapping.upsert({
    where: { classroom_id_emoji: { classroom_id: classroomId, emoji } },
    create: { classroom_id: classroomId, emoji, grade, description: 'Test grade' },
    update: {},
  });
  return emoji;
}

/**
 * Read the highest-value emoji configured for a classroom's grade scale. Tests
 * use this to click a real emoji button rather than hardcoding one.
 */
export async function getFirstEmojiMapping(
  classroomId: string
): Promise<{ emoji: string; grade: number } | null> {
  const prisma = getTestPrisma();
  const mapping = await prisma.emojiMapping.findFirst({
    where: { classroom_id: classroomId },
    orderBy: { grade: 'desc' },
    select: { emoji: true, grade: true },
  });
  return mapping ?? null;
}

/** Count `assignment_grades` rows for a git_repo_assignment. */
export async function countAssignmentGrades(gitRepoAssignmentId: string): Promise<number> {
  const prisma = getTestPrisma();
  return prisma.assignmentGrade.count({
    where: { git_repo_assignment_id: gitRepoAssignmentId },
  });
}

/** Fetch `assignment_grades` rows (emoji + grader) for a git_repo_assignment. */
export async function findAssignmentGrades(
  gitRepoAssignmentId: string
): Promise<Array<{ id: string; emoji: string; grader_id: string | null }>> {
  const prisma = getTestPrisma();
  return prisma.assignmentGrade.findMany({
    where: { git_repo_assignment_id: gitRepoAssignmentId },
    select: { id: true, emoji: true, grader_id: true },
  });
}

/** Delete all grades for a git_repo_assignment (test cleanup / pre-condition). */
export async function clearAssignmentGrades(gitRepoAssignmentId: string): Promise<void> {
  const prisma = getTestPrisma();
  await prisma.assignmentGrade.deleteMany({
    where: { git_repo_assignment_id: gitRepoAssignmentId },
  });
}

/**
 * Directly insert a grade row, modelling a TA who has already graded. Used to
 * set up the student grade-view test (grades must exist AND be released for the
 * student to see them). Returns the created row id.
 */
export async function seedAssignmentGrade(
  gitRepoAssignmentId: string,
  emoji: string,
  graderId: string | null = null
): Promise<string> {
  const prisma = getTestPrisma();
  const row = await prisma.assignmentGrade.create({
    data: {
      git_repo_assignment_id: gitRepoAssignmentId,
      emoji,
      grader_id: graderId,
    },
    select: { id: true },
  });
  return row.id;
}

/**
 * `seedAssignmentGrade` with an explicit `created_at`, for a matrix case that
 * needs two distinct graders' rows to sort a specific way relative to each
 * other and to a regrade's own `created_at` (e.g. "TA graded first, Other TA
 * graded later, both before the regrade was filed"). Prisma's `created_at`
 * has `@default(now())`, which this overrides directly rather than racing
 * real clock time between seed calls.
 */
export async function seedAssignmentGradeAt(
  gitRepoAssignmentId: string,
  emoji: string,
  graderId: string | null,
  createdAt: Date
): Promise<string> {
  const prisma = getTestPrisma();
  const row = await prisma.assignmentGrade.create({
    data: {
      git_repo_assignment_id: gitRepoAssignmentId,
      emoji,
      grader_id: graderId,
      created_at: createdAt,
    },
    select: { id: true },
  });
  return row.id;
}

export interface SeededRegradeRequest {
  id: string;
  status: 'IN_REVIEW' | 'APPROVED' | 'DENIED';
}

/**
 * Insert a `regrade_requests` row directly (repo submissions only — this
 * never touches `quiz_attempt_id`). `IN_REVIEW` by default; `status`,
 * `resolvedById`, `resolvedAt` are overridable so a test can seed an
 * already-resolved or a legacy/edge-case row (e.g. matrix case 16: a status
 * of `APPROVED` seeded directly, never reached by a live Approve).
 */
export async function seedRegradeRequest(
  gitRepoAssignmentId: string,
  classroomId: string,
  studentId: string,
  previousGrade: string[],
  options: {
    status?: 'IN_REVIEW' | 'APPROVED' | 'DENIED';
    createdAt?: Date;
    resolvedById?: string | null;
    resolvedAt?: Date | null;
    studentComment?: string | null;
  } = {}
): Promise<SeededRegradeRequest> {
  const prisma = getTestPrisma();
  const { status = 'IN_REVIEW', createdAt, resolvedById = null, resolvedAt = null } = options;
  const row = await prisma.regradeRequest.create({
    data: {
      git_repo_assignment_id: gitRepoAssignmentId,
      classroom_id: classroomId,
      student_id: studentId,
      previous_grade: previousGrade,
      status,
      student_comment: options.studentComment ?? null,
      ...(createdAt ? { created_at: createdAt } : {}),
      ...(status !== 'IN_REVIEW'
        ? { resolved_by_id: resolvedById, resolved_at: resolvedAt ?? new Date() }
        : {}),
    },
    select: { id: true, status: true },
  });
  return row as SeededRegradeRequest;
}

/** Flip an assignment's `grades_released` flag (controls student visibility). */
export async function setGradesReleased(assignmentId: string, released: boolean): Promise<void> {
  const prisma = getTestPrisma();
  await prisma.assignment.update({
    where: { id: assignmentId },
    data: { grades_released: released },
  });
}

export interface SeededTAGrading extends SeededStudentSubmission {
  graderAssignmentId: string;
  gradeId: string;
}

/**
 * Seed a self-contained submission, assign `graderId` (a TA) as its grader, and
 * record a grade so the TA shows up on the grading leaderboard with non-zero
 * activity. The leaderboard is driven by `git_repo_assignment_graders` rows
 * (assigned graders), with `completed` counting assignments that have at least
 * one `assignment_grades` row — see gitRepoAssignmentGrader.findGradersProgress.
 * Idempotent on `title` (deletes any prior repository, which cascades).
 */
export async function seedTAGradedSubmission(
  classroomId: string,
  studentId: string,
  graderId: string,
  title: string
): Promise<SeededTAGrading> {
  const prisma = getTestPrisma();
  const submission = await seedStudentSubmission(classroomId, studentId, title, {
    status: 'CLOSED',
  });

  const grade = await prisma.assignmentGrade.create({
    data: {
      git_repo_assignment_id: submission.gitRepoAssignmentId,
      emoji: '⭐',
      grader_id: graderId,
    },
    select: { id: true },
  });

  const graderAssignment = await prisma.gitRepoAssignmentGrader.upsert({
    where: {
      git_repo_assignment_id_grader_id: {
        git_repo_assignment_id: submission.gitRepoAssignmentId,
        grader_id: graderId,
      },
    },
    create: {
      git_repo_assignment_id: submission.gitRepoAssignmentId,
      grader_id: graderId,
    },
    update: {},
    select: { id: true },
  });

  return { ...submission, graderAssignmentId: graderAssignment.id, gradeId: grade.id };
}

/** Count `git_repo_assignment_graders` rows for a grader within a classroom. */
export async function countGraderAssignments(
  classroomId: string,
  graderId: string
): Promise<number> {
  const prisma = getTestPrisma();
  return prisma.gitRepoAssignmentGrader.count({
    where: {
      grader_id: graderId,
      git_repo_assignment: { git_repo: { classroom_id: classroomId } },
    },
  });
}

// Quiz helpers.
// The dev seed creates no quizzes, so quiz specs seed their own uniquely-named
// rows and clean up afterwards. A Quiz maps to the `quizzes` table.

export interface SeededQuiz {
  id: string;
  name: string;
}

/** The module seeded quizzes live in: every quiz is an assignment in a module. */
export const SEEDED_QUIZ_MODULE_TITLE = 'zz-E2E Quizzes';

/** The classroom's seeded-quiz module, created on first use. */
export async function seededQuizModuleId(classroomId: string): Promise<string> {
  const prisma = getTestPrisma();
  const module = await prisma.module.upsert({
    where: { classroom_id_title: { classroom_id: classroomId, title: SEEDED_QUIZ_MODULE_TITLE } },
    update: {},
    create: {
      classroom_id: classroomId,
      title: SEEDED_QUIZ_MODULE_TITLE,
      slug: 'zz-e2e-quizzes',
      is_published: true,
      position: 1000,
    },
    select: { id: true },
  });
  return module.id;
}

/**
 * Create or move a quiz's QUIZ assignment into `moduleId`, written the way the
 * quiz service writes it: title = quiz name, weight and publish state from the
 * quiz, and the quiz's own columns left as their mirror. A quiz reaches a
 * module only through its assignment.
 */
export async function placeQuizInModule(
  quizId: string,
  moduleId: string,
  position = 0
): Promise<{ id: string }> {
  const prisma = getTestPrisma();
  const quiz = await prisma.quiz.findUniqueOrThrow({
    where: { id: quizId },
    select: { name: true, weight: true, status: true, due_date: true, updated_at: true },
  });
  const fields = {
    module_id: moduleId,
    position,
    title: quiz.name,
    weight: quiz.weight,
    is_published: quiz.status !== 'DRAFT',
    student_deadline: quiz.due_date,
    closes_at: quiz.status === 'CLOSED' ? quiz.updated_at : null,
  };
  return prisma.assignment.upsert({
    where: { quiz_id: quizId },
    update: fields,
    create: { ...fields, type: 'QUIZ', quiz_id: quizId },
    select: { id: true },
  });
}

/**
 * Create a self-contained PUBLISHED quiz for a classroom so quiz-list/detail
 * specs have a real row to render and assert on, as an assignment in the
 * classroom's seeded-quiz module (every quiz lives in a module). Deletes any
 * prior row with the same name first (so the helper is idempotent and
 * deterministic); its assignment goes with it.
 */
export async function seedQuiz(
  classroomId: string,
  name: string,
  options: { status?: 'DRAFT' | 'PUBLISHED' | 'CLOSED'; weight?: number } = {}
): Promise<SeededQuiz> {
  const prisma = getTestPrisma();
  const { status = 'PUBLISHED', weight = 10 } = options;

  await prisma.quiz.deleteMany({ where: { classroom_id: classroomId, name } });

  const quiz = await prisma.quiz.create({
    data: {
      classroom_id: classroomId,
      name,
      rubric_prompt: 'Assess understanding of core concepts.',
      subject: 'JavaScript Fundamentals',
      difficulty_level: 'Beginner',
      question_count: 5,
      max_attempts: 1,
      weight,
      status,
    },
    select: { id: true, name: true },
  });
  await placeQuizInModule(quiz.id, await seededQuizModuleId(classroomId));

  return quiz;
}

/**
 * Ensure the classroom's OWNER has an active PRO subscription so Pro-gated
 * features (quizzes, pages) render instead of throwing the 403 "requires a Pro
 * subscription" boundary. Pro tier is resolved off the owner membership's user
 * (ClassmojiService.subscription.getProStateForClassroomId: any accepted owner
 * with an active PRO). Idempotent.
 */
export async function ensureClassroomProTier(classroomSlug: string): Promise<void> {
  const prisma = getTestPrisma();
  const classroom = await prisma.classroom.findFirst({
    where: { slug: classroomSlug },
    include: {
      memberships: {
        where: { role: 'OWNER' },
        select: { user_id: true },
      },
    },
  });
  const ownerUserId = classroom?.memberships[0]?.user_id;
  if (!ownerUserId) {
    throw new Error(`No OWNER membership found for classroom slug "${classroomSlug}"`);
  }

  const existing = await prisma.subscription.findFirst({
    where: { user_id: ownerUserId },
    orderBy: { created_at: 'desc' },
    select: { id: true },
  });

  if (existing) {
    await prisma.subscription.update({
      where: { id: existing.id },
      data: { tier: 'PRO', ends_at: null, cancelled_at: null },
    });
  } else {
    await prisma.subscription.create({
      data: { user_id: ownerUserId, tier: 'PRO' },
    });
  }
}

/** Delete a quiz by id. Safe to call in cleanup even if already deleted. */
export async function deleteQuizById(id: string): Promise<void> {
  const prisma = getTestPrisma();
  await prisma.quiz.delete({ where: { id } }).catch(() => undefined);
}

/** Delete all quizzes for a classroom whose name matches a prefix (cleanup). */
export async function deleteQuizzesByNamePrefix(
  classroomId: string,
  prefix: string
): Promise<void> {
  const prisma = getTestPrisma();
  await prisma.quiz.deleteMany({
    where: { classroom_id: classroomId, name: { startsWith: prefix } },
  });
}

// ---------------------------------------------------------------------------
// Modules
// ---------------------------------------------------------------------------

export interface SeededModule {
  moduleId: string;
  title: string;
}

type ModuleItemKind = 'PAGE' | 'REPOSITORY' | 'QUIZ' | 'SLIDE' | 'FORM';

// Mirrors ITEM_TYPE_COLUMN in module.service.
const MODULE_ITEM_COLUMN: Record<
  ModuleItemKind,
  'page_id' | 'repository_id' | 'quiz_id' | 'slide_id' | 'form_id'
> = {
  PAGE: 'page_id',
  REPOSITORY: 'repository_id',
  QUIZ: 'quiz_id',
  SLIDE: 'slide_id',
  FORM: 'form_id',
};

/**
 * Create a Module for a classroom. Idempotent by title (deletes any prior row
 * of the same title first, cascading to its items).
 */
export async function seedModule(
  classroomId: string,
  title: string,
  options: { isPublished?: boolean } = {}
): Promise<SeededModule> {
  const prisma = getTestPrisma();
  await prisma.module
    .delete({ where: { classroom_id_title: { classroom_id: classroomId, title } } })
    .catch(() => undefined);

  const module = await prisma.module.create({
    data: {
      classroom_id: classroomId,
      title,
      slug: title.toLowerCase().replace(/\s+/g, '-'),
      is_published: options.isPublished ?? false,
    },
  });
  return { moduleId: module.id, title: module.title };
}

/**
 * Append an item of the given type to a module at the given position. A QUIZ
 * is placed through its assignment (`placeQuizInModule`), as the app places
 * one; the returned id is then the assignment's.
 */
export async function addModuleItem(
  moduleId: string,
  type: ModuleItemKind,
  targetId: string,
  position = 0
): Promise<{ id: string }> {
  if (type === 'QUIZ') return placeQuizInModule(targetId, moduleId, position);
  const prisma = getTestPrisma();
  const item = await prisma.moduleItem.create({
    data: { module_id: moduleId, item_type: type, position, [MODULE_ITEM_COLUMN[type]]: targetId },
  });
  return { id: item.id };
}

/** The ordered item ids of a module (for asserting reorder). */
export async function getModuleItemOrder(moduleId: string): Promise<string[]> {
  const prisma = getTestPrisma();
  const items = await prisma.moduleItem.findMany({
    where: { module_id: moduleId },
    orderBy: { position: 'asc' },
    select: { id: true },
  });
  return items.map(i => i.id);
}

export async function getModulePublishedState(moduleId: string): Promise<boolean> {
  const prisma = getTestPrisma();
  const module = await prisma.module.findUnique({
    where: { id: moduleId },
    select: { is_published: true },
  });
  return module?.is_published ?? false;
}

/** Delete a module by id. Safe to call in cleanup even if already deleted. */
export async function deleteModuleById(id: string): Promise<void> {
  const prisma = getTestPrisma();
  await prisma.module.delete({ where: { id } }).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------

export interface SeededForm {
  formId: string;
  title: string;
  /** The form's address segment: `{pagesUrl}/{class}/forms/{slug}`. */
  slug: string;
}

/**
 * A minimal one-question definition, parsed through the real contract so the
 * stored JSON carries the same `definition_version` and minted field ids a
 * form published through form.service would.
 */
const seedFormDefinition = () =>
  parseFormDefinition([{ type: 'short_text', label: 'Your name', required: true }]);

/**
 * Create a form for a classroom, optionally already published.
 *
 * Writes the rows form.service.publish would rather than calling it: a form is
 * OPEN only when it has a revision AND `current_revision_id` points at it, and
 * a spec that skipped either would be asserting against a state the app never
 * produces. `slug` is passed explicitly (not derived by the service's
 * uniquifier) so the caller can assert the resulting href deterministically.
 *
 * Idempotent by slug — the classroom's existing form at that address is deleted
 * first, which is why callers must use a namespaced (`zz-…`) title.
 */
export async function seedForm(
  classroomId: string,
  title: string,
  options: {
    status?: 'DRAFT' | 'OPEN' | 'CLOSED';
    access?: 'PUBLIC' | 'CLASSROOM';
    closesAt?: Date | null;
    /** Defaults to the classroom's OWNER, which every seeded classroom has. */
    createdBy?: string;
  } = {}
): Promise<SeededForm> {
  const prisma = getTestPrisma();
  const { status = 'OPEN', access = 'PUBLIC', closesAt = null } = options;
  const slug = title.toLowerCase().replace(/\s+/g, '-');

  await prisma.form.deleteMany({ where: { classroom_id: classroomId, slug } });

  let createdBy = options.createdBy;
  if (!createdBy) {
    const owner = await prisma.classroomMembership.findFirst({
      where: { classroom_id: classroomId, role: 'OWNER' },
      select: { user_id: true },
    });
    if (!owner) throw new Error(`No OWNER membership found for classroom ${classroomId}`);
    createdBy = owner.user_id;
  }

  const definition = seedFormDefinition();
  const form = await prisma.form.create({
    data: {
      classroom_id: classroomId,
      title,
      slug,
      access,
      status: 'DRAFT',
      draft_fields: definition as object,
      created_by: createdBy,
      closes_at: closesAt,
    },
  });

  // A DRAFT has no revision by definition — that is exactly why the student
  // tree hides it — so only a published form gets one.
  if (status !== 'DRAFT') {
    const revision = await prisma.formRevision.create({
      data: { form_id: form.id, version: 1, fields: definition as object },
    });
    await prisma.form.update({
      where: { id: form.id },
      data: { current_revision_id: revision.id, status },
    });
  }

  return { formId: form.id, title: form.title, slug: form.slug };
}

/**
 * Delete a form by id. Cascades to its revisions and responses. Safe to call in
 * cleanup even if already deleted — but delete the enclosing module FIRST, so
 * the module item referencing this form is gone before the form is.
 */
export async function deleteFormById(id: string): Promise<void> {
  const prisma = getTestPrisma();
  await prisma.form.delete({ where: { id } }).catch(() => undefined);
}

/** Upsert the three student-navigation visibility toggles for a classroom. */
export async function setClassroomNavVisibility(
  classroomSlug: string,
  flags: { showModules?: boolean; showPages?: boolean }
): Promise<void> {
  const prisma = getTestPrisma();
  const classroom = await prisma.classroom.findFirst({
    where: { slug: classroomSlug },
    select: { id: true },
  });
  if (!classroom) throw new Error(`No classroom for slug "${classroomSlug}"`);

  const data = {
    ...(flags.showModules !== undefined ? { show_modules: flags.showModules } : {}),
    ...(flags.showPages !== undefined ? { show_pages: flags.showPages } : {}),
  };

  await prisma.classroomSettings.upsert({
    where: { classroom_id: classroom.id },
    create: { classroom_id: classroom.id, ...data },
    update: data,
  });
}

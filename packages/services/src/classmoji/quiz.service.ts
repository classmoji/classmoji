import getPrisma, { USER_STAFF_VIEW_SELECT } from '@classmoji/database';
import {
  countingQuizAttempt,
  effectivePercentage,
  isClosed,
  isOpenQuizAttempt,
  quizAttemptGrade,
  isReleased,
  mirroredQuizStatus,
  mirroredQuizWeight,
  withLogins,
} from '@classmoji/utils';
import { normalizeExcludedPaths } from '@classmoji/utils/quiz-excluded-paths';
import { checkHintCost, checkMaxAnswers } from '@classmoji/utils/quiz-agent';
import type { Prisma, QuizGradingStrategy, QuizStatus, Role } from '@classmoji/database/client';
import * as assignmentService from './assignment.service.ts';
import { findScaleByClassroomId } from './emojiMapping.service.ts';
import {
  MODULE_REQUIRED_MESSAGE,
  QUIZ_ASSIGNMENT_SELECT,
  QuizAssignmentError,
  mirrorQuizFromAssignment,
  notifyQuizPublished,
  setQuizAssignmentPublished,
  type QuizAssignmentRow,
} from './quizAssignment.service.ts';
import {
  SOURCE_MATERIAL_INCLUDE,
  setQuizSourceMaterial,
  sourceMaterialOf,
  type SourceMaterialRef,
} from './quizSourceMaterial.service.ts';
import { queueGradeSync } from './ltiGradeQueue.ts';

export { QuizAssignmentError } from './quizAssignment.service.ts';

/**
 * A quiz's place in the course, as the quiz form's Assignment panel writes
 * it. Each field is optional on an update (absent = unchanged); `moduleId` is
 * required to create a quiz. Dates take an ISO string, a Date, or null to
 * clear; `weight` and `tokensPerHour` are numbers of 0 or more. An empty
 * `tokensPerHour` (null or '') means the classroom's default price.
 */
export interface QuizAssignmentInput {
  moduleId?: string | null;
  /** Opens: students see the quiz from then on. Null = when published. */
  releaseAt?: string | Date | null;
  dueDate?: string | Date | null;
  /** Closes: no new attempt from then on. Null = never closes. */
  closesAt?: string | Date | null;
  weight?: string | number | null;
  tokensPerHour?: string | number | null;
  isPublished?: boolean;
}

interface QuizCreateInput {
  name: string;
  classroomId: string;
  repositoryId?: string | null;
  systemPrompt?: string | null;
  rubricPrompt: string;
  subject?: string | null;
  difficultyLevel?: string | null;
  /** Old shape, routed to the assignment's due date. */
  dueDate?: string | Date | null;
  /** Old shape: DRAFT = unpublished, PUBLISHED = published, CLOSED = published and closed now. */
  status?: QuizStatus;
  /** Old shape, routed to the assignment's weight. */
  weight?: string | number | null;
  questionCount?: string | number | null;
  includeCodeContext?: boolean;
  maxAttempts?: string | number | null;
  gradingStrategy?: QuizGradingStrategy;
  /** The quiz's assignment; `moduleId` is required. */
  assignment?: QuizAssignmentInput;
  /**
   * The documents the quiz is about, ONE ordered list across pages and decks.
   * Absent leaves the material alone; a list replaces it (an empty list clears
   * it). Validated by setQuizSourceMaterial, in the quiz's own transaction.
   */
  sourceMaterial?: SourceMaterialRef[];
  /** Let the quiz agent search the whole course, not only the linked material. */
  courseSearchEnabled?: boolean;
  /**
   * "Paths to exclude" for a code-aware quiz: glob patterns relative to the
   * repository root, like .gitignore lines. Absent saves none; checked by
   * `normalizeExcludedPaths` (a bad list throws `QuizExcludedPathsError`).
   */
  excludedPaths?: string[];
  /**
   * Let the quiz agent attach an editable code sandbox to a question. Absent
   * saves it off. Each attempt pins it at its first turn.
   */
  codeSandboxEnabled?: boolean;
  /**
   * Points off each answer given after a hint (0-50; absent = 15), and the
   * answers a question takes (1-20; absent = 5). A value out of range is
   * refused (`invalid_value`). Each attempt pins both at its first turn.
   */
  hintCost?: string | number | null;
  maxAnswers?: string | number | null;
}

interface QuizUpdateInput {
  name?: string;
  repositoryId?: string | null;
  systemPrompt?: string | null;
  rubricPrompt?: string;
  subject?: string | null;
  difficultyLevel?: string | null;
  /** Old shapes, as on QuizCreateInput: routed to the assignment when there is one. */
  dueDate?: string | Date | null;
  status?: QuizStatus;
  weight?: string | number | null;
  questionCount?: string | number | null;
  includeCodeContext?: boolean;
  maxAttempts?: string | number | null;
  gradingStrategy?: QuizGradingStrategy;
  /**
   * Assignment changes. A quiz with no assignment yet gets one when this
   * names a module; without a module, assignment fields are refused.
   */
  assignment?: QuizAssignmentInput;
  /** As on QuizCreateInput: absent = unchanged, a list replaces the material. */
  sourceMaterial?: SourceMaterialRef[];
  courseSearchEnabled?: boolean;
  /** As on QuizCreateInput: absent = unchanged, a list replaces them (empty clears). */
  excludedPaths?: string[];
  /** As on QuizCreateInput: absent = unchanged. Attempts already started keep their pin. */
  codeSandboxEnabled?: boolean;
  /** As on QuizCreateInput: absent = unchanged. Attempts already started keep their pin. */
  hintCost?: string | number | null;
  maxAnswers?: string | number | null;
}

interface QuizMembership {
  role: Role;
  classroom_id?: string | null;
  user_id?: string | null;
  userId?: string | null;
}

/**
 * Roles that may read the staff view of a classroom's quizzes — the whole
 * teaching team, matching the route gates on /admin, /teacher and /assistant
 * quizzes and the MCP QUIZ_ROLES set. Kept as a named constant rather than an
 * inline array so a future role addition has one place to land.
 */
export const QUIZ_STAFF_ROLES = ['OWNER', 'TEACHER', 'ASSISTANT'] as const;

/**
 * Roles that may read the STUDENT view of a classroom's quizzes: students, plus
 * the teaching team previewing what a student sees. Matches the gate on the
 * student quizzes route, which every prefix's modules tree links into.
 */
export const QUIZ_STUDENT_VIEW_ROLES = ['STUDENT', ...QUIZ_STAFF_ROLES] as const;

/**
 * Thrown when the caller's membership does not entitle them to the staff quiz
 * list.
 *
 * A TYPED error rather than a bare `Error` on purpose: callers cannot tell an
 * authorization refusal from a genuine fault in a plain `Error`, so a role gap
 * here surfaced to the user as a 500 rather than a 403 — which is exactly how
 * the TEACHER gap in this function stayed invisible. `status` lets a route map
 * it without string-matching the message, and `code` lets MCP tools branch on
 * the reason the same way they do for StaffServiceError.
 */
export class QuizAccessError extends Error {
  code: 'membership_required' | 'role_not_allowed' | 'classroom_mismatch';
  /** HTTP status a web caller should surface. Always a refusal, never a fault. */
  status = 403;

  constructor(code: QuizAccessError['code'], message: string) {
    super(message);
    this.name = 'QuizAccessError';
    this.code = code;
  }
}

/**
 * A quiz's "Paths to exclude" that cannot be saved (empty, absolute, "..",
 * too many, ...). `message` says which pattern and why, in words the quiz form
 * and the MCP tools show as is; nothing has been written.
 */
export class QuizExcludedPathsError extends Error {
  code = 'invalid_excluded_paths' as const;
  /** HTTP status a web caller should answer with. */
  status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'QuizExcludedPathsError';
  }
}

/**
 * quiz.update refuses a status change it cannot make: a DRAFT quiz cannot be
 * CLOSED, because a closed quiz stays visible to students and a draft has
 * never been published to them. Publish it first.
 */
export class QuizStatusChangeError extends Error {
  code = 'invalid_status_change' as const;
  /** HTTP status a web caller should answer with. */
  status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'QuizStatusChangeError';
  }
}

export const CLOSE_DRAFT_QUIZ_REFUSAL = 'Publish the quiz before closing it';

/** The list to store, checked; throws `QuizExcludedPathsError` for a bad one. */
function excludedPathsToStore(input: unknown): string[] {
  const result = normalizeExcludedPaths(input);
  if (!result.ok) throw new QuizExcludedPathsError(result.error);
  return result.value;
}

/**
 * What create hands back: the row with its repository, attempts and
 * assignment (a new quiz has no attempts, so that is one join).
 */
const QUIZ_WRITE_INCLUDE = {
  repository: true,
  assignment: { include: { module: { select: { id: true, title: true } } } },
  attempts: {
    include: {
      user: { select: USER_STAFF_VIEW_SELECT },
    },
  },
} as const;

type Tx = Prisma.TransactionClient;

/** A date field of the panel: undefined = unchanged, null or '' = cleared. */
const dateInput = (label: string, value: string | Date | null | undefined) => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new QuizAssignmentError('invalid_value', `${label} is not a date`);
  }
  return date;
};

/** A count field of the panel: undefined = unchanged, null or '' = 0. */
const countInput = (
  label: string,
  value: string | number | null | undefined,
  { integer }: { integer: boolean }
) => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || (integer && !Number.isInteger(number))) {
    throw new QuizAssignmentError(
      'invalid_value',
      `${label} must be ${integer ? 'a whole number' : 'a number'} of 0 or more`
    );
  }
  return number;
};

/**
 * A save's hint cost and answers per question, checked: absent (undefined)
 * leaves a column alone; anything else must be a whole number in its range
 * (`checkHintCost` / `checkMaxAnswers`, the form's own rules), else the save
 * is refused (`invalid_value`) before anything is written.
 */
const answerRuleColumns = (data: {
  hintCost?: string | number | null;
  maxAnswers?: string | number | null;
}): { hint_cost?: number; max_answers?: number } => {
  const columns: { hint_cost?: number; max_answers?: number } = {};
  if (data.hintCost !== undefined) {
    const checked = checkHintCost(data.hintCost);
    if (!checked.ok) throw new QuizAssignmentError('invalid_value', checked.error);
    columns.hint_cost = checked.value;
  }
  if (data.maxAnswers !== undefined) {
    const checked = checkMaxAnswers(data.maxAnswers);
    if (!checked.ok) throw new QuizAssignmentError('invalid_value', checked.error);
    columns.max_answers = checked.value;
  }
  return columns;
};

/** The assignment columns a save changes, after the inputs are checked. */
interface AssignmentChanges {
  moduleId?: string;
  release_at?: Date | null;
  student_deadline?: Date | null;
  closes_at?: Date | null;
  weight?: number;
  tokens_per_hour?: number | null;
  is_published?: boolean;
}

/**
 * What a save asks of the quiz's assignment: the `assignment` object, with
 * the old flat fields folded in where the object does not name the same
 * thing (`dueDate` → due, `weight` → weight, `status` → published, and
 * CLOSED also closes now). Throws QuizAssignmentError on a bad value.
 */
const assignmentChangesOf = (
  data: Pick<QuizUpdateInput, 'assignment' | 'dueDate' | 'weight' | 'status'>,
  now: Date
): AssignmentChanges => {
  const input = data.assignment ?? {};
  const changes: AssignmentChanges = {};
  if (typeof input.moduleId === 'string' && input.moduleId) changes.moduleId = input.moduleId;
  const releaseAt = dateInput('Opens', input.releaseAt);
  if (releaseAt !== undefined) changes.release_at = releaseAt;
  const due = dateInput('Due', input.dueDate !== undefined ? input.dueDate : data.dueDate);
  if (due !== undefined) changes.student_deadline = due;
  const closes = dateInput('Closes', input.closesAt);
  if (closes !== undefined) changes.closes_at = closes;
  const weight = countInput('Weight', input.weight !== undefined ? input.weight : data.weight, {
    integer: false,
  });
  if (weight !== undefined) changes.weight = weight;
  // Empty = the classroom's default price; a number is this quiz's own.
  const tokensPerHour =
    input.tokensPerHour === null || input.tokensPerHour === ''
      ? null
      : countInput('Tokens per hour', input.tokensPerHour, { integer: true });
  if (tokensPerHour !== undefined) changes.tokens_per_hour = tokensPerHour;
  if (input.isPublished !== undefined) changes.is_published = input.isPublished === true;
  else if (data.status !== undefined) changes.is_published = data.status !== 'DRAFT';
  if (data.status === 'CLOSED' && changes.closes_at === undefined) changes.closes_at = now;
  return changes;
};

/** Whether the save names any assignment field in the new shape. */
const namesAssignmentFields = (input: QuizAssignmentInput | undefined) =>
  !!input && Object.values(input).some(value => value !== undefined);

/** The module, if it is in the quiz's classroom; refused otherwise. */
const requireModuleInClassroom = async (tx: Tx, moduleId: string, classroomId: string) => {
  const module = await tx.module.findFirst({
    where: { id: moduleId, classroom_id: classroomId },
    select: { id: true },
  });
  if (!module) {
    throw new QuizAssignmentError('module_not_found', 'Module not found in this classroom', 404);
  }
};

/**
 * Create a quiz and its assignment, and its source material when given, in
 * ONE transaction: a module from another classroom, or an unknown or foreign
 * document id, rolls everything back. The quiz's due date, weight and status
 * are written as a mirror of the assignment. A quiz created published tells
 * the class once it has committed.
 */
export const create = async (data: QuizCreateInput) => {
  // Checked before the transaction opens: a bad value writes nothing.
  const excludedPaths =
    data.excludedPaths === undefined ? undefined : excludedPathsToStore(data.excludedPaths);
  const answerRules = answerRuleColumns(data);
  const now = new Date();
  const changes = assignmentChangesOf(data, now);
  const moduleId = changes.moduleId;
  if (!moduleId) throw new QuizAssignmentError('module_required', MODULE_REQUIRED_MESSAGE);

  const { quizId, assignment } = await getPrisma().$transaction(async tx => {
    await requireModuleInClassroom(tx, moduleId, data.classroomId);
    const schedule = {
      is_published: changes.is_published ?? false,
      closes_at: changes.closes_at ?? null,
      student_deadline: changes.student_deadline ?? null,
      weight: changes.weight ?? 0,
    };
    const quiz = await createQuizRow(
      tx,
      { ...data, excludedPaths, answerRules },
      {
        due_date: schedule.student_deadline,
        weight: mirroredQuizWeight(schedule.weight),
        status: mirroredQuizStatus(schedule, now),
      }
    );
    const assignment = await assignmentService.createInTx(tx, {
      module_id: moduleId,
      type: 'QUIZ',
      quiz_id: quiz.id,
      title: data.name,
      weight: schedule.weight,
      is_published: schedule.is_published,
      student_deadline: schedule.student_deadline,
      release_at: changes.release_at ?? null,
      closes_at: schedule.closes_at,
      tokens_per_hour: changes.tokens_per_hour ?? null,
    });
    if (data.sourceMaterial !== undefined) {
      await setQuizSourceMaterial(tx, {
        quizId: quiz.id,
        classroomId: data.classroomId,
        material: data.sourceMaterial,
      });
    }
    return { quizId: quiz.id, assignment };
  });

  if (assignment.is_published) await notifyQuizPublished(assignment, now);

  return withLogins(
    await getPrisma().quiz.findUniqueOrThrow({ where: { id: quizId }, include: QUIZ_WRITE_INCLUDE })
  );
};

/** The quiz's own columns; due date, weight and status come from the assignment. */
const createQuizRow = (
  tx: Prisma.TransactionClient,
  data: QuizCreateInput & { answerRules: { hint_cost?: number; max_answers?: number } },
  mirror: { due_date: Date | null; weight: number; status: QuizStatus }
) =>
  tx.quiz.create({
    select: { id: true },
    data: {
      name: data.name,
      classroom_id: data.classroomId,
      repository_id: data.repositoryId || null,
      system_prompt: data.systemPrompt || null,
      rubric_prompt: data.rubricPrompt,
      subject: data.subject || null,
      difficulty_level: data.difficultyLevel || null,
      ...mirror,
      question_count: Math.min(20, Math.max(1, parseInt(String(data.questionCount ?? 5), 10) || 5)),
      include_code_context: data.includeCodeContext || false,
      max_attempts: data.maxAttempts !== undefined ? parseInt(String(data.maxAttempts), 10) : 1,
      grading_strategy: data.gradingStrategy || 'HIGHEST',
      course_search_enabled: data.courseSearchEnabled === true,
      code_sandbox_enabled: data.codeSandboxEnabled === true,
      ...data.answerRules,
      ...(data.excludedPaths !== undefined ? { excluded_paths: data.excludedPaths } : {}),
    },
  });

/** The module-move refusals of assignment.moveToModuleEndTx, as quiz refusals. */
const translateMoveError = (error: unknown): never => {
  if (error instanceof Error && error.message === 'Module not found in classroom') {
    throw new QuizAssignmentError('module_not_found', 'Module not found in this classroom', 404);
  }
  throw error;
};

/**
 * A save whose rows changed between its first read and its locks: it found no
 * assignment to lock, then, under the quiz row's lock, the assignment another
 * save created meanwhile; or it locked the modules of a move and then found
 * the assignment moved to another module meanwhile. The save runs again.
 */
class SaveRaceError extends Error {}

/**
 * Update a quiz and, when the save names any, its assignment, in ONE
 * transaction.
 *
 * - Content fields (name, prompts, questions, source material, excluded
 *   paths) are the quiz's. A new name renames the assignment too.
 * - Assignment fields go to the quiz's assignment, and the quiz's due date,
 *   weight and status are mirrored from it. A module change moves the
 *   assignment to the end of the new module (refused for a module outside the
 *   quiz's classroom).
 * - A quiz with no assignment gets one when the save names a module; its
 *   current due date, weight and publish state carry over unless the save
 *   says otherwise (a CLOSED quiz closes at its last update). Without a
 *   module, the old flat fields still write the quiz's own columns, as
 *   before; new-shape assignment fields are refused.
 *
 * Notifications (published, due date changed) go out after the commit.
 *
 * Two first saves of a quiz with no assignment, at once, take turns on the
 * quiz row: the second sees the first's assignment and saves onto it. A move
 * whose quiz another save moved meanwhile runs again from where it now is.
 */
export const update = async (quizId: string, data: QuizUpdateInput) => {
  // Checked first: a value out of range writes nothing.
  const updateData: Prisma.QuizUpdateInput = { ...answerRuleColumns(data) };
  const now = new Date();
  const changes = assignmentChangesOf(data, now);

  if (data.name !== undefined) updateData.name = data.name;
  if (data.repositoryId !== undefined) {
    // Use relation syntax for updating repository
    if (data.repositoryId === null) {
      updateData.repository = { disconnect: true };
    } else {
      updateData.repository = { connect: { id: data.repositoryId } };
    }
  }
  if (data.systemPrompt !== undefined) updateData.system_prompt = data.systemPrompt;
  if (data.rubricPrompt !== undefined) updateData.rubric_prompt = data.rubricPrompt;
  if (data.subject !== undefined) updateData.subject = data.subject;
  if (data.difficultyLevel !== undefined) updateData.difficulty_level = data.difficultyLevel;
  if (data.questionCount !== undefined)
    updateData.question_count = Math.min(
      20,
      Math.max(1, parseInt(String(data.questionCount), 10) || 5)
    );
  if (data.includeCodeContext !== undefined)
    updateData.include_code_context = data.includeCodeContext;
  if (data.maxAttempts !== undefined)
    updateData.max_attempts = parseInt(String(data.maxAttempts), 10);
  if (data.gradingStrategy !== undefined) updateData.grading_strategy = data.gradingStrategy;
  if (data.courseSearchEnabled !== undefined)
    updateData.course_search_enabled = data.courseSearchEnabled === true;
  if (data.excludedPaths !== undefined)
    updateData.excluded_paths = excludedPathsToStore(data.excludedPaths);
  if (data.codeSandboxEnabled !== undefined)
    updateData.code_sandbox_enabled = data.codeSandboxEnabled === true;

  // One transaction, as in create: the material is validated against the
  // quiz's own classroom (read back from the row, not taken from the caller),
  // and a bad id or module rolls every change back with it.
  //
  // Returns the quiz's own columns and its assignment, which is all any caller
  // reads (the MCP quiz_update summary; the web action ignores it). Attempts
  // and their users are not loaded: an interactive transaction holds its
  // connection and has a time limit, and a long-running quiz can have
  // hundreds of attempts.
  const saveIn = async (tx: Tx) => {
    // Locks first, in the order every other writer of a quiz's assignment
    // takes them, so two writers cannot wait on each other: the module rows a
    // move touches (sorted by id, as moveToModuleEndTx and module.deleteById
    // take them), then the assignment row, then the quiz row. The assignment
    // row is locked before it is read, so two saves at once see each other's
    // result and a publish is announced once.
    // The module the assignment was in when its move's locks were chosen
    // (undefined when the save moves nothing).
    let lockedFromModuleId: string | null | undefined;
    if (changes.moduleId) {
      const placed = await tx.quiz.findUnique({
        where: { id: quizId },
        select: { classroom_id: true, assignment: { select: { module_id: true } } },
      });
      if (placed) {
        lockedFromModuleId = placed.assignment?.module_id ?? null;
        const moduleIds = [...new Set([placed.assignment?.module_id, changes.moduleId])]
          .filter((id): id is string => Boolean(id))
          .sort();
        for (const moduleId of moduleIds) {
          await tx.$queryRaw`SELECT id FROM modules WHERE id = ${moduleId} AND classroom_id = ${placed.classroom_id} FOR UPDATE`;
        }
      }
    }
    const locked = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM assignments WHERE quiz_id = ${quizId} FOR UPDATE`;
    if (locked.length === 0) {
      // No assignment to lock: the quiz row is the lock, so two first saves
      // at once take turns. One that waited may find the assignment the other
      // created; it runs again, taking the assignment's lock first like
      // every other writer.
      await tx.$queryRaw`SELECT id FROM quizzes WHERE id = ${quizId} FOR UPDATE`;
      const appeared = await tx.assignment.findUnique({
        where: { quiz_id: quizId },
        select: { id: true },
      });
      if (appeared) throw new SaveRaceError();
    }
    // This attempt's own copy: a run that goes again starts from the input.
    const quizData: Prisma.QuizUpdateInput = { ...updateData };
    const current = await tx.quiz.findUnique({
      where: { id: quizId },
      select: {
        classroom_id: true,
        status: true,
        weight: true,
        due_date: true,
        updated_at: true,
        assignment: { select: QUIZ_ASSIGNMENT_SELECT },
      },
    });
    if (!current) throw new QuizAssignmentError('not_found', 'Quiz not found', 404);
    // Moved elsewhere between the read above and the locks: the module that
    // is locked is not the one it leaves. Run again from the new module.
    if (
      lockedFromModuleId !== undefined &&
      (current.assignment?.module_id ?? null) !== lockedFromModuleId
    ) {
      throw new SaveRaceError();
    }

    // DRAFT → CLOSED is refused (see QuizStatusChangeError), read in the same
    // transaction as the write.
    if (data.status === 'CLOSED') {
      const published = current.assignment
        ? current.assignment.is_published
        : current.status !== 'DRAFT';
      if (!published) throw new QuizStatusChangeError(CLOSE_DRAFT_QUIZ_REFUSAL);
    }

    let assignment: QuizAssignmentRow | null = current.assignment;
    let previous: {
      student_deadline: Date | null;
      is_published: boolean;
      release_at: Date | null;
    } | null = assignment && {
      student_deadline: assignment.student_deadline,
      is_published: assignment.is_published,
      release_at: assignment.release_at,
    };

    // An unassigned quiz saved without a module keeps the old behaviour for
    // the old flat fields; the new assignment fields need a module.
    if (!assignment && !changes.moduleId) {
      if (namesAssignmentFields(data.assignment)) {
        throw new QuizAssignmentError('module_required', MODULE_REQUIRED_MESSAGE);
      }
      if (data.dueDate !== undefined) quizData.due_date = changes.student_deadline ?? null;
      if (data.status !== undefined) quizData.status = data.status;
      if (data.weight !== undefined) quizData.weight = mirroredQuizWeight(changes.weight ?? 0);
    }

    const quiz = await tx.quiz.update({ where: { id: quizId }, data: quizData });

    if (assignment) {
      const assignmentData: Prisma.AssignmentUncheckedUpdateInput = {};
      if (data.name !== undefined) assignmentData.title = data.name;
      if (changes.release_at !== undefined) assignmentData.release_at = changes.release_at;
      if (changes.student_deadline !== undefined) {
        assignmentData.student_deadline = changes.student_deadline;
      }
      if (changes.closes_at !== undefined) assignmentData.closes_at = changes.closes_at;
      // The old "PUBLISHED" reopened a closed quiz; it still does.
      if (
        data.status === 'PUBLISHED' &&
        changes.closes_at === undefined &&
        isClosed(assignment.closes_at, now)
      ) {
        assignmentData.closes_at = null;
      }
      if (changes.weight !== undefined) assignmentData.weight = changes.weight;
      if (changes.tokens_per_hour !== undefined) {
        assignmentData.tokens_per_hour = changes.tokens_per_hour;
      }
      if (changes.is_published !== undefined) assignmentData.is_published = changes.is_published;

      const moves = Boolean(changes.moduleId && changes.moduleId !== assignment.module_id);
      if (moves) {
        await assignmentService
          .moveToModuleEndTx(tx, assignment.id, changes.moduleId!, quiz.classroom_id)
          .catch(translateMoveError);
      }
      // A content-only save leaves the assignment (and the mirror) alone.
      if (moves || Object.keys(assignmentData).length > 0) {
        assignment = await tx.assignment.update({
          where: { id: assignment.id },
          data: assignmentData,
          select: QUIZ_ASSIGNMENT_SELECT,
        });
        await mirrorQuizFromAssignment(tx, assignment, now);
      }
    } else if (changes.moduleId) {
      // First module for a quiz that had none: what it had carries over.
      await requireModuleInClassroom(tx, changes.moduleId, quiz.classroom_id);
      const wasPublished = current.status !== 'DRAFT';
      const created = await assignmentService.createInTx(tx, {
        module_id: changes.moduleId,
        type: 'QUIZ',
        quiz_id: quiz.id,
        title: quiz.name,
        weight: changes.weight ?? current.weight,
        is_published: changes.is_published ?? wasPublished,
        student_deadline:
          changes.student_deadline !== undefined ? changes.student_deadline : current.due_date,
        release_at: changes.release_at ?? null,
        closes_at:
          changes.closes_at !== undefined
            ? changes.closes_at
            : current.status === 'CLOSED'
              ? current.updated_at
              : null,
        tokens_per_hour: changes.tokens_per_hour ?? null,
      });
      assignment = await tx.assignment.findUniqueOrThrow({
        where: { id: created.id },
        select: QUIZ_ASSIGNMENT_SELECT,
      });
      // Students already saw a published quiz, and its old due date: neither
      // is news.
      previous = {
        student_deadline: current.due_date,
        is_published: wasPublished,
        release_at: null,
      };
      await mirrorQuizFromAssignment(tx, assignment, now);
    }

    if (data.sourceMaterial !== undefined) {
      await setQuizSourceMaterial(tx, {
        quizId: quiz.id,
        classroomId: quiz.classroom_id,
        material: data.sourceMaterial,
      });
    }
    const saved = await tx.quiz.findUniqueOrThrow({
      where: { id: quizId },
      include: { assignment: { include: { module: { select: { id: true, title: true } } } } },
    });
    return { saved, assignment, previous };
  };

  let result: Awaited<ReturnType<typeof saveIn>>;
  for (let attempt = 1; ; attempt++) {
    try {
      result = await getPrisma().$transaction(saveIn);
      break;
    } catch (error) {
      if (error instanceof SaveRaceError && attempt < 3) continue;
      throw error;
    }
  }

  const { assignment, previous } = result;
  if (assignment && previous) {
    const notifyFields: Record<string, unknown> = {};
    if (changes.student_deadline !== undefined) {
      notifyFields.student_deadline = changes.student_deadline;
    }
    await assignmentService.notifyAfterUpdate(
      assignment.id,
      notifyFields,
      { ...previous, grades_released: false },
      { ...assignment, grades_released: false }
    );
  }
  // Which attempt counts, the due date, and whether the quiz counts at all.
  if (
    data.gradingStrategy !== undefined ||
    data.status !== undefined ||
    changes.student_deadline !== undefined ||
    changes.release_at !== undefined ||
    changes.is_published !== undefined
  ) {
    await queueGradeSync({ quizId });
  }
  return result.saved;
};

const deleteQuiz = async (quizId: string) => {
  return getPrisma().quiz.delete({
    where: { id: quizId },
  });
};
export { deleteQuiz as delete };

/**
 * One quiz with its classroom, repository, assignment and attempts, plus `source_material`:
 * the linked pages and decks in material order, drafts included (a staff and
 * server-side read; the student list below filters drafts out).
 */
export const findById = async (quizId: string) => {
  const quiz = await getPrisma().quiz.findUnique({
    where: { id: quizId },
    include: {
      repository: true,
      classroom: true,
      // Its place in the course: module, schedule, weight, published.
      assignment: { include: { module: { select: { id: true, title: true } } } },
      attempts: {
        include: {
          user: { select: USER_STAFF_VIEW_SELECT },
        },
      },
      ...SOURCE_MATERIAL_INCLUDE,
    },
  });
  if (!quiz) return null;
  const { page_links: _pageLinks, slide_links: _slideLinks, ...rest } = quiz;
  return withLogins({ ...rest, source_material: sourceMaterialOf(quiz) });
};

export const findByClassroom = async (classroomId: string, membership: QuizMembership | null) => {
  return getQuizzesByOrganization(classroomId, membership);
};

export const getQuizzesByOrganization = async (
  classroomId: string,
  membership: QuizMembership | null
) => staffQuizRows(classroomId, membership);

/**
 * One quiz of a classroom as the staff list shows it (the same row, stats
 * included), read on its own: the query is scoped to this quiz id AND this
 * classroom, so it loads only that quiz's attempts, and an id from another
 * classroom finds nothing. Null when the classroom has no such quiz. Same
 * access rule as the list.
 */
export const findOneForStaff = async (
  classroomId: string,
  quizId: string,
  membership: QuizMembership | null
) => {
  // No id is no quiz: never the class-wide read with its newest row.
  if (typeof quizId !== 'string' || quizId === '') return null;
  return (await staffQuizRows(classroomId, membership, quizId))[0] ?? null;
};

/** The staff list's rows (all of a classroom's quizzes, or the one `quizId`), after its access rule. */
const staffQuizRows = async (
  classroomId: string,
  membership: QuizMembership | null,
  quizId?: string
) => {
  if (!membership) {
    throw new QuizAccessError(
      'membership_required',
      'Membership required to access classroom quizzes'
    );
  }

  if (!(QUIZ_STAFF_ROLES as readonly string[]).includes(membership.role)) {
    throw new QuizAccessError(
      'role_not_allowed',
      `[quiz] ${membership.role} may not read the staff quiz list ` +
        `(expected one of ${QUIZ_STAFF_ROLES.join(', ')})`
    );
  }

  const membershipClassroomId = membership.classroom_id?.toString() ?? null;
  if (membershipClassroomId && membershipClassroomId !== classroomId.toString()) {
    throw new QuizAccessError('classroom_mismatch', 'Membership does not match classroom');
  }

  const [quizzes, emojiScale] = await Promise.all([
    getQuizzesWithAttempts(classroomId, quizId),
    // What an adjusted attempt's emoji is worth.
    findScaleByClassroomId(classroomId),
  ]);

  // Calculate statistics for each quiz (effective scores: a staff adjustment
  // replaces the AI's score).
  return withLogins(quizzes).map(({ page_links, slide_links, ...quiz }) => {
    const scores = quiz.attempts
      .filter(a => a.completed_at !== null)
      .map(a => effectivePercentage(a, emojiScale))
      .filter((value): value is number => value !== null);
    const avgScore =
      scores.length > 0 ? scores.reduce((sum, value) => sum + value, 0) / scores.length : null;

    return {
      ...quiz,
      // Staff list: drafts included, flagged by is_draft.
      source_material: sourceMaterialOf({
        classroom_id: quiz.classroom_id,
        page_links,
        slide_links,
      }),
      attemptsCount: quiz._count.attempts,
      avgScore: avgScore !== null ? Math.round(avgScore) : null,
    };
  });
};

/** Every quiz of a classroom (or only `quizId`, in that classroom) with its attempts, for staff. */
const getQuizzesWithAttempts = (classroomId: string, quizId?: string) =>
  getPrisma().quiz.findMany({
    where: { classroom_id: classroomId, ...(quizId !== undefined ? { id: quizId } : {}) },
    include: {
      repository: true,
      // The quiz's assignment owns its module, schedule, weight and publish
      // state; a quiz with none is in no module.
      assignment: {
        select: {
          id: true,
          module_id: true,
          module: { select: { id: true, title: true } },
          release_at: true,
          student_deadline: true,
          closes_at: true,
          weight: true,
          tokens_per_hour: true,
          is_published: true,
        },
      },
      attempts: {
        include: {
          user: { select: USER_STAFF_VIEW_SELECT },
        },
      },
      _count: {
        select: { attempts: true },
      },
      ...SOURCE_MATERIAL_INCLUDE,
    },
    orderBy: { created_at: 'desc' },
  });

/**
 * The attempt columns the student quiz list reads (its table, tab filters and
 * focus metrics) and the scoring below needs. Selected rather than spread:
 * an attempt row also carries the agent config, the session token and the
 * codebase path, none of which leave the server.
 */
const STUDENT_ATTEMPT_SELECT = {
  id: true,
  attempt_number: true,
  started_at: true,
  completed_at: true,
  // An unfinished attempt is running only on the chat runtime (`isOpenQuizAttempt`).
  agent_runtime: true,
  score: true,
  feedback: true,
  session_status: true,
  questions_asked: true,
  last_activity: true,
  partial_credit_percentage: true,
  first_attempt_percentage: true,
  total_duration_ms: true,
  unfocused_duration_ms: true,
  // The student's own staff adjustment and comment: the score that counts,
  // the comment, and who wrote the comment and when (name only).
  adjusted_emoji: true,
  instructor_comment: true,
  adjusted_at: true,
  comment_at: true,
  comment_by: { select: { name: true } },
} as const;

/**
 * The quizzes a member sees on the student quiz list, with their own attempts.
 *
 * A quiz with an assignment is listed once the assignment is published and
 * its Opens date (`release_at`) has passed. A quiz with no assignment (in no
 * module) keeps the old rule: its own status is PUBLISHED. Closed quizzes —
 * past the assignment's close date, or a CLOSED quiz with no assignment —
 * take no new attempt from a student but stay visible when `includeClosed` is
 * set, so a student keeps the quiz they finished and its score; the student
 * quiz list asks for them. Each row carries `closed`.
 */
export const getQuizzesForStudent = async (
  classroomId: string,
  userId: string,
  membership: QuizMembership | null,
  { includeClosed = false }: { includeClosed?: boolean } = {}
) => {
  if (!membership) {
    throw new Error('Membership required to access student quizzes');
  }

  const membershipClassroomId = membership.classroom_id?.toString() ?? null;
  if (membershipClassroomId && membershipClassroomId !== classroomId.toString()) {
    throw new Error('Membership does not match classroom');
  }

  // Students plus the whole teaching team: staff open this list to preview a
  // quiz the way a student sees it, and the modules tree's quiz leaf lands
  // every role here. Same set as the route gate — when the two disagreed, the
  // route admitted a role the service then refused.
  if (!(QUIZ_STUDENT_VIEW_ROLES as readonly string[]).includes(membership.role)) {
    throw new QuizAccessError(
      'role_not_allowed',
      `[quiz] ${membership.role} may not read the student quiz list ` +
        `(expected one of ${QUIZ_STUDENT_VIEW_ROLES.join(', ')})`
    );
  }

  if (membership.role === 'STUDENT') {
    const membershipUserId = membership.user_id?.toString() ?? membership.userId?.toString();
    if (membershipUserId && membershipUserId !== userId.toString()) {
      throw new Error('Students may only access their own quizzes');
    }
  }

  const now = new Date();
  // What an adjusted attempt's emoji is worth, and the emoji the list shows.
  const emojiScalePromise = findScaleByClassroomId(classroomId);
  const listed = await getPrisma().quiz.findMany({
    where: {
      classroom_id: classroomId,
      OR: [
        {
          assignment: {
            is_published: true,
            OR: [{ release_at: null }, { release_at: { lte: now } }],
          },
        },
        {
          assignment: { is: null },
          status: includeClosed ? { in: ['PUBLISHED', 'CLOSED'] } : 'PUBLISHED',
        },
      ],
    },
    include: {
      repository: true,
      // The quiz's assignment owns its module, due date, schedule and weight
      // where it has one.
      assignment: {
        select: {
          id: true,
          module_id: true,
          module: { select: { id: true, title: true } },
          is_published: true,
          release_at: true,
          student_deadline: true,
          closes_at: true,
          weight: true,
        },
      },
      attempts: {
        where: { user_id: userId },
        orderBy: { started_at: 'desc' }, // Most recent first
        select: STUDENT_ATTEMPT_SELECT,
      },
      ...SOURCE_MATERIAL_INCLUDE,
    },
    orderBy: { created_at: 'desc' },
  });

  /** Past the assignment's close date, or (no assignment) a CLOSED quiz. */
  const closedOf = (quiz: { status: QuizStatus; assignment: { closes_at: Date | null } | null }) =>
    quiz.assignment ? isClosed(quiz.assignment.closes_at, now) : quiz.status === 'CLOSED';
  const quizzes = includeClosed ? listed : listed.filter(quiz => !closedOf(quiz));
  const emojiScale = await emojiScalePromise;

  // Add attempt metadata for each quiz
  return quizzes.map(({ page_links, slide_links, ...quiz }) => {
    const attempts = quiz.attempts || [];
    const attemptCount = attempts.length;
    const maxAttempts = quiz.max_attempts ?? 1;
    const hasUnlimitedAttempts = maxAttempts === 0;

    // Check if user can create new attempts. Staff preview quizzes repeatedly,
    // so they are not held to max_attempts — TEACHER included, or a teacher
    // would be locked out of their own quiz after one preview. A student
    // starts attempts on an open quiz that has not closed, as the start gate
    // (quizAttempt.createNew) requires.
    const isInstructor = (QUIZ_STAFF_ROLES as readonly string[]).includes(membership.role);
    const closed = closedOf(quiz);
    const open = quiz.assignment
      ? quiz.assignment.is_published && isReleased(quiz.assignment.release_at, now)
      : quiz.status === 'PUBLISHED';
    const canCreateNew =
      isInstructor || (open && !closed && (hasUnlimitedAttempts || attemptCount < maxAttempts));

    // Process all attempts with metadata (without counting flag yet)
    const baseAttempts = attempts.map((attempt, index) => {
      const attemptNumber = attemptCount - index; // Reverse numbering (oldest = 1)
      const isCompleted = !!attempt.completed_at;

      // Calculate focus metrics
      let focusMetrics = null;
      const totalMs = attempt.total_duration_ms ?? null;
      const unfocusedMs = attempt.unfocused_duration_ms ?? null;
      if (totalMs !== null && unfocusedMs !== null) {
        const focusedMs = Math.max(0, totalMs - unfocusedMs);
        const percentage = totalMs > 0 ? Math.round((focusedMs / totalMs) * 100) : 100;
        focusMetrics = { totalMs, unfocusedMs, focusedMs, percentage };
      }

      // The effective score (a staff adjustment when there is one) and both
      // faces of it as the classroom's emoji; the AI's own score stays on
      // `partial_credit_percentage`.
      const grade = quizAttemptGrade(attempt, emojiScale);
      const partialCreditScore = grade.effective.percentage;
      const firstAttemptScore =
        typeof attempt.first_attempt_percentage === 'number'
          ? attempt.first_attempt_percentage
          : null;

      return {
        ...attempt,
        attemptNumber,
        // `not_finished`: an unfinished attempt from the retired ai-agent
        // runtime, which can never be resumed (read-only).
        status: isCompleted
          ? 'completed'
          : isOpenQuizAttempt(attempt)
            ? 'in_progress'
            : 'not_finished',
        focusMetrics,
        partialCreditScore,
        firstAttemptScore,
        scoreEmoji: grade.effective.emoji,
        originalScoreEmoji: grade.original.emoji,
        adjusted: grade.adjusted,
        band: grade.effective.band,
      };
    });

    const scoredAttempts = baseAttempts.filter(
      attempt => attempt.completed_at && attempt.partialCreditScore !== null
    );
    const bestScore =
      scoredAttempts.length > 0
        ? Math.max(...scoredAttempts.map(a => a.partialCreditScore ?? 0))
        : null;

    // The shared selector (@classmoji/utils quizScore), so this list, the
    // results page, the gradebook and the Assignments page agree.
    const counting = countingQuizAttempt(baseAttempts, quiz.grading_strategy, emojiScale);
    const countingAttemptId = counting?.id ?? null;
    const currentScore = counting?.partialCreditScore ?? null;

    const processedAttempts = baseAttempts.map(attempt => ({
      ...attempt,
      isCounting: attempt.id === countingAttemptId,
    }));

    return {
      ...quiz,
      closed,
      // The student view names published documents only.
      source_material: sourceMaterialOf(
        { classroom_id: quiz.classroom_id, page_links, slide_links },
        { publishedOnly: true }
      ),
      attemptCount,
      attempts: processedAttempts,
      attemptsSummary: {
        count: attemptCount,
        canCreateNew,
        bestScore,
        currentScore,
        countingAttemptId,
      },
    };
  });
};

/**
 * Publish a quiz: its assignment is published through the one quiz publish
 * function (assignment row locked, quiz mirrored, the class told once, and
 * only when the quiz is open now). A quiz with no module has no assignment
 * to publish and is refused. Returns the quiz row with `notified` (whether
 * the class was told) and `sourceMaterialAllDraft` (every linked document is
 * still a draft, so students cannot start it yet).
 */
export const publish = async (quizId: string) => {
  const quiz = await getPrisma().quiz.findUnique({
    where: { id: quizId },
    select: { assignment: { select: { id: true } } },
  });
  if (!quiz) throw new QuizAssignmentError('not_found', 'Quiz not found', 404);
  if (!quiz.assignment) {
    throw new QuizAssignmentError(
      'module_required',
      'Choose a module for this quiz before publishing it'
    );
  }
  const result = await setQuizAssignmentPublished(quiz.assignment.id, true);
  const row = await getPrisma().quiz.findUniqueOrThrow({
    where: { id: quizId },
    include: { assignment: { include: { module: { select: { id: true, title: true } } } } },
  });
  return {
    ...row,
    wasPublished: result.wasPublished,
    notified: result.notified,
    sourceMaterialAllDraft: result.sourceMaterialAllDraft,
  };
};

/**
 * Each quiz's grading strategy, by quiz id: what the counting-attempt selector
 * (`countingQuizAttempt` / `quizStanding` in @classmoji/utils) needs to know.
 * Ids that match no quiz are simply absent.
 */
export const findGradingStrategies = async (
  quizIds: string[]
): Promise<Record<string, QuizGradingStrategy>> => {
  if (quizIds.length === 0) return {};
  const quizzes = await getPrisma().quiz.findMany({
    where: { id: { in: quizIds } },
    select: { id: true, grading_strategy: true },
  });
  return Object.fromEntries(quizzes.map(q => [q.id, q.grading_strategy]));
};

// Aliases for consistent naming across services
export const createQuiz = create;
export const updateQuiz = update;
export const getQuizById = findById;
export const getQuizzesByClassroom = findByClassroom;
export const publishQuiz = publish;

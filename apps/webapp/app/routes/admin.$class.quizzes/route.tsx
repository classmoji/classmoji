import { useEffect, useState } from 'react';
import { useFetcher, useLocation, useNavigate, useParams, Outlet } from 'react-router';
import { useCallout, Pill, Button, type PillHue } from '@classmoji/ui-components';
import QuizFormDrawer from '~/components/features/quizzes/QuizFormDrawer';
import { Table, Typography, Space, Popconfirm } from 'antd';
import dayjs from 'dayjs';
import type { ColumnsType } from 'antd/es/table';
import { IconSend, IconTrash, IconLock } from '@tabler/icons-react';
import {
  TableActionButtons,
  RowActionButton,
  EditableCell,
  ButtonNew,
  RowTitleLink,
  PageTitle,
} from '~/components';
import { CenteredCell } from '~/components/ui/display/CenteredCell';
import { useProportionalTable } from '~/hooks';
import { ClassmojiService, QuizAccessError } from '@classmoji/services';
import {
  canAuthorQuiz,
  isOpenQuizAttempt,
  quizAssignmentKeysIn,
  quizAuthorSettingKeysIn,
  quizPercentageEmoji,
} from '@classmoji/utils';
import Emoji from '~/components/ui/display/Emoji';
import {
  QUIZ_AUTHOR_ONLY,
  CLOSE_QUIZ_COPY,
  deleteQuizCopy,
  publishQuizCopy,
  quizListStatus,
  scheduledLabel,
  type QuizListStatus,
} from './quizList';
import { namedAction } from '~/utils/namedAction.server';
import {
  addClassroomAuditLog,
  assertClassroomAccess,
  assertClassroomMutationAllowed,
  type AuditMetadata,
} from '~/utils/helpers';
import { quizzesVisibleOrThrow } from '~/utils/classroomProFlag.server';
import type { Route } from './+types/route';
import { useGitWeb } from '~/hooks/useGitWeb';
import type React from 'react';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';

const { Text } = Typography;

/** Each column's rough weight — bigger content need, bigger share. Quiz
 * Name's is roughly 2x the others' own average, so its title and module
 * caption (ellipsizing past it) get noticeably more room without it ever
 * being a rigid, non-shrinking width; see `proportionalColumnWidths`. */
const QUIZ_COLUMN_WEIGHTS = {
  name: 2.5,
  weight: 1.0,
  dueDate: 2.0,
  status: 1.1,
  attempts: 1.0,
  actions: 2.1,
};
/** Each column's realistic minimum (Due Date 200 for its icon plus the full
 * weekday-prefixed date and time, e.g. "Thu Dec 10, 10:49 AM"; Actions 230
 * for up to three labeled buttons) — below the table's resulting floor, it
 * scrolls horizontally with Quiz Name pinned in view instead of squeezing
 * every column past its own real minimum. */
const QUIZ_COLUMN_MINS = {
  name: 160,
  weight: 70,
  dueDate: 200,
  status: 110,
  attempts: 90,
  actions: 230,
};

/**
 * Said alongside a successful save that leaves a quiz published while every
 * document linked as its source material is still a draft: students cannot
 * start it until one is published. Saving is still allowed.
 */
const SOURCE_MATERIAL_DRAFT_WARNING =
  'All source material is still draft; students will not be able to start this quiz.';

/** At least one linked document, and every one of them a draft. */
const allSourceMaterialDraft = (
  quiz: { source_material?: ReadonlyArray<{ is_draft: boolean }> } | null | undefined
) => Boolean(quiz?.source_material?.length) && quiz!.source_material!.every(doc => doc.is_draft);

/**
 * quiz.create/update refuse source material that is malformed or not in this
 * classroom with a ResourceLinkServiceError, and roll the quiz write back.
 * Matched by name so the check does not depend on which copy of the class the
 * error came from.
 */
const isSourceMaterialRefusal = (error: unknown) =>
  (error as { name?: unknown } | null)?.name === 'ResourceLinkServiceError';

/**
 * The refusal's `conflict` code: another save of the same quiz's material
 * committed first, and this one was rolled back whole. Saving again is the fix.
 */
const isSourceMaterialConflict = (error: unknown) =>
  (error as { code?: unknown } | null)?.code === 'conflict';

const SOURCE_MATERIAL_CONFLICT =
  "Someone else saved this quiz's source material at the same time. Reload and save again.";

/**
 * quiz.create/update refuse "Paths to exclude" they cannot save (empty,
 * absolute, "..", too many) with a QuizExcludedPathsError before writing
 * anything; its message names the pattern and is shown as is. Matched by name,
 * as above.
 */
const isExcludedPathsRefusal = (error: unknown): error is Error =>
  (error as { name?: unknown } | null)?.name === 'QuizExcludedPathsError';

/**
 * quiz.update refuses to close a quiz that is still a draft with a
 * QuizStatusChangeError ("Publish the quiz before closing it"), shown as is.
 * Matched by name, as above.
 */
const isStatusChangeRefusal = (error: unknown): error is Error =>
  (error as { name?: unknown } | null)?.name === 'QuizStatusChangeError';

/**
 * quiz.create/update/publish refuse an assignment write they cannot make (no
 * module, a module outside this class, a value out of range) with a
 * QuizAssignmentError carrying the HTTP status; its message is shown as is.
 * Matched by name, as above.
 */
const isAssignmentRefusal = (error: unknown): error is Error & { status?: number } =>
  (error as { name?: unknown } | null)?.name === 'QuizAssignmentError';

interface AdminQuiz {
  id: string;
  name: string;
  moduleId: string | null;
  moduleTitle: string | null;
  systemPrompt: string | null;
  rubricPrompt: string | null;
  subject: string;
  difficultyLevel: string;
  dueDate: string | Date | null;
  /** Opens: students see the quiz from then on (null = when published). */
  releaseAt: string | Date | null;
  status: QuizListStatus;
  weight: number;
  questionCount: number;
  maxAttempts: number;
  gradingStrategy: string;
  includeCodeContext: boolean;
  attemptsCount: number;
  /** The average effective grade as the classroom's emoji (E1: no number shown). */
  avgEmoji: string | null;
  attemptStatus: string | null;
  userAttempt: Record<string, unknown> | null;
  [key: string]: unknown;
}

export async function loader({ params, request }: Route.LoaderArgs) {
  const classSlug = params.class!;

  const { userId, classroom, membership } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'],
    resourceType: 'ADMIN_QUIZ_ACCESS',
    attemptedAction: 'view_admin_quizzes',
  });

  // A classroom without quizzes (not Pro, switched off, or no quiz runtime on
  // this server) has no quiz screens: the URL answers like any other that
  // names nothing.
  if (!(await quizzesVisibleOrThrow(classroom.id))) {
    throw new Response('Not Found', { status: 404 });
  }

  const user = await ClassmojiService.user.findById(userId);

  // Get all quizzes for admin (including drafts).
  //
  // The service keeps its own role list, so it can disagree with the gate above
  // — and when it did, its bare Error surfaced as a 500 rather than a refusal.
  // A QuizAccessError is always a refusal, so it is answered as one: a future
  // role gap between the two lists fails visibly instead of looking like a
  // server fault.
  let quizzesWithAttempts;
  // The classroom's scale: the average grade is shown as its emoji.
  const emojiScale = await ClassmojiService.emojiMapping.findScaleByClassroomId(classroom.id);
  try {
    quizzesWithAttempts = await ClassmojiService.quiz.findByClassroom(classroom.id, membership);
  } catch (error) {
    if (error instanceof QuizAccessError) {
      throw new Response('You do not have access to this classroom’s quizzes', { status: 403 });
    }
    throw error;
  }

  // Transform quizzes for frontend compatibility. Module, due date, weight and
  // status are the quiz's assignment's; a quiz with none is in no module.
  const now = new Date();
  const transformedQuizzes = quizzesWithAttempts.map(quiz => {
    // Find admin's attempt for preview functionality
    const adminAttempt = quiz.attempts?.find(a => String(a.user_id) === String(userId));
    let attemptStatus = null;

    if (adminAttempt) {
      // `not_finished`: an unfinished attempt from the retired ai-agent
      // runtime, which can't be resumed.
      attemptStatus = adminAttempt.completed_at
        ? 'completed'
        : isOpenQuizAttempt(adminAttempt)
          ? 'in_progress'
          : 'not_finished';
    }

    const assignment = quiz.assignment;
    return {
      id: quiz.id, // Already a string UUID
      name: quiz.name,
      moduleId: assignment?.module?.id ?? null,
      moduleTitle: assignment?.module?.title ?? null,
      systemPrompt: quiz.system_prompt,
      rubricPrompt: quiz.rubric_prompt,
      subject: quiz.subject || '',
      difficultyLevel: quiz.difficulty_level || 'Beginner',
      dueDate: assignment ? assignment.student_deadline : quiz.due_date,
      releaseAt: assignment?.release_at ?? null,
      status: quizListStatus(assignment, now),
      weight: assignment ? assignment.weight : quiz.weight,
      questionCount: quiz.question_count || 5,
      maxAttempts: quiz.max_attempts ?? 1,
      gradingStrategy: quiz.grading_strategy || 'HIGHEST',
      includeCodeContext: quiz.include_code_context || false,
      attemptsCount: quiz.attemptsCount,
      avgEmoji: quizPercentageEmoji(quiz.avgScore, emojiScale),
      // Include admin's attempt data for preview. Only the fields a preview
      // needs: the attempt row is joined to its user, whose row carries far
      // more than this list uses.
      attemptStatus,
      userAttempt: adminAttempt
        ? { id: adminAttempt.id, completed_at: adminAttempt.completed_at }
        : null,
    };
  });

  return {
    org: params.class,
    classroomId: classroom.id,
    quizzes: transformedQuizzes,
    userLogin: user?.login || null,
    // Owner and teacher create, publish, weight and delete quizzes; a
    // teaching assistant edits their content (Decision 4(b)). The action
    // enforces it; this only shapes the screen.
    canAuthor: canAuthorQuiz(membership?.role),
  };
}

/** The action names this route answers (the handlers below are typed against it). */
const QUIZ_ACTIONS = [
  'createQuiz',
  'updateQuiz',
  'deleteQuiz',
  'publishQuiz',
  'closeQuiz',
  'updateWeight',
  'clearMyAttempts',
] as const;
type QuizAction = (typeof QUIZ_ACTIONS)[number];

/** The body's `_action` when it is one of this route's, else 'unknown'. */
const knownQuizAction = (value: unknown): QuizAction | 'unknown' =>
  typeof value === 'string' && (QUIZ_ACTIONS as readonly string[]).includes(value)
    ? (value as QuizAction)
    : 'unknown';

export const action = async ({ params, request }: Route.ActionArgs) => {
  const classSlug = params.class!;

  const data = await request.json();

  const { userId, classroom, membership } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug,
    allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT'],
    resourceType: 'ADMIN_QUIZ_ACTION',
    attemptedAction: knownQuizAction(data._action),
    metadata: {
      quiz_id: typeof data.id === 'string' ? data.id : null,
    },
  });
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:admin.quizzes'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });
  // Checked here as well as in the loader: a tab opened before quizzes were
  // hidden can still post, and a publish emails the class.
  if (!(await quizzesVisibleOrThrow(classroom.id))) {
    throw new Response('Not Found', { status: 404 });
  }

  // Create FormData with the action from the JSON
  const formData = new FormData();
  if (data._action) {
    formData.append('_action', data._action);
  }

  // Each branch audits once its write has landed, under the MCP quiz tools'
  // resource_type ('QUIZ') and keyed on the quiz id. The AuditLogAction enum
  // has no PUBLISH, so publish and weight changes are UPDATE with the intent
  // carried in `tool`.
  const audit = (action: string, resourceId: string, metadata: AuditMetadata) =>
    addClassroomAuditLog({
      request,
      classroomId: classroom.id,
      userId,
      role: membership!.role,
      action,
      resourceType: 'QUIZ',
      resourceId,
      metadata,
    });

  const notFound = () =>
    new Response(JSON.stringify({ error: 'Quiz not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });

  const sourceMaterialNotFound = () =>
    new Response(JSON.stringify({ error: 'Some of the source material is not in this class' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });

  const sourceMaterialConflict = () =>
    new Response(JSON.stringify({ error: SOURCE_MATERIAL_CONFLICT }), {
      status: 409,
      headers: { 'Content-Type': 'application/json' },
    });

  const excludedPathsRefused = (error: Error) =>
    new Response(JSON.stringify({ error: error.message }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });

  /** A QuizStatusChangeError from quiz.update: its message, as the form shows it. */
  const statusChangeRefused = (error: Error) =>
    new Response(JSON.stringify({ error: error.message }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });

  /** A ResourceLinkServiceError from quiz.create/update, as the form shows it. */
  const sourceMaterialRefused = (error: unknown) =>
    isSourceMaterialConflict(error) ? sourceMaterialConflict() : sourceMaterialNotFound();

  /** A QuizAssignmentError: its message, at its status. */
  const assignmentRefused = (error: Error & { status?: number }) =>
    new Response(JSON.stringify({ error: error.message }), {
      status: error.status ?? 400,
      headers: { 'Content-Type': 'application/json' },
    });

  // Decision 4(b): the owner and teachers author quizzes (create, publish,
  // weight, schedule, delete); a teaching assistant edits a quiz's content and
  // name. Enforced here, per intent, because /teacher and /assistant re-export
  // this action and the gate above admits the whole teaching team.
  const canAuthor = canAuthorQuiz(membership!.role);
  const authorOnly = () =>
    new Response(JSON.stringify({ error: QUIZ_AUTHOR_ONLY }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });

  /** The draft warning for a quiz that is now published, read after the write. */
  const publishedDraftWarning = async (quizId: string) =>
    allSourceMaterialDraft(await ClassmojiService.quiz.findById(quizId))
      ? { warning: SOURCE_MATERIAL_DRAFT_WARNING }
      : {};

  /**
   * Resolve a quiz THAT BELONGS TO THE CLASSROOM THIS REQUEST WAS AUTHORIZED
   * FOR, or answer 404.
   *
   * Authorization binds to `params.class`, but the quiz id arrives in the JSON
   * body and `quiz.service` resolves quizzes by id alone — so without this the
   * two are unrelated and a caller authorized for one classroom could name a
   * quiz in another. Every mutation below proves the classroom BEFORE it writes
   * and before it audits, which is also what keeps the audit row truthful: a
   * row naming this classroom must describe a write that landed here.
   *
   * Same check the MCP quiz tools make via `loadQuizInClassroom`
   * (apps/mcp/src/tools/shared.ts), and the same uniform rejection: an unknown
   * id and another classroom's quiz are indistinguishable to the caller.
   */
  const loadQuizInClassroom = async (quizId: string) => {
    if (!quizId) return null;
    const quiz = await ClassmojiService.quiz.findById(quizId);
    return quiz && quiz.classroom_id === classroom.id ? quiz : null;
  };

  /**
   * Resolve a repository id supplied in the body against this classroom.
   *
   * `quiz.create`/`quiz.update` connect the repository relation by id with no
   * classroom check of their own, so an id from another classroom would link
   * across the boundary. Absent/null is legitimate (an unlinked quiz) and
   * passes through; a NAMED repository must live in this classroom.
   */
  const resolveRepositoryId = async (repositoryId: unknown) => {
    if (repositoryId === undefined || repositoryId === null || repositoryId === '') {
      return { ok: true as const, value: repositoryId };
    }
    const repository = await ClassmojiService.repository.findById(String(repositoryId));
    if (!repository || repository.classroom_id !== classroom.id) {
      return { ok: false as const, value: null };
    }
    return { ok: true as const, value: repositoryId };
  };

  return namedAction(formData, {
    async createQuiz() {
      if (!canAuthor) return authorOnly();
      const { ...quizData } = data;
      const repository = await resolveRepositoryId(quizData.repositoryId);
      if (!repository.ok) return notFound();
      let newQuiz;
      try {
        // The quiz, its assignment (module checked against this classroom)
        // and its source material are written in one transaction.
        newQuiz = await ClassmojiService.quiz.create({
          ...quizData,
          classroomId: classroom.id,
        });
      } catch (error) {
        if (isSourceMaterialRefusal(error)) return sourceMaterialRefused(error);
        if (isExcludedPathsRefusal(error)) return excludedPathsRefused(error);
        if (isAssignmentRefusal(error)) return assignmentRefused(error);
        throw error;
      }
      await audit('CREATE', newQuiz.id, {
        tool: 'web:quizzes.create',
        name: newQuiz.name,
        repository_id: newQuiz.repository_id ?? null,
        module_id: newQuiz.assignment?.module_id ?? null,
        // As the row was saved: a create without the switch saves it off.
        code_sandbox_enabled: newQuiz.code_sandbox_enabled === true,
        // Short numbers, as saved (the column defaults when the body has none).
        hint_cost: newQuiz.hint_cost,
        max_answers: newQuiz.max_answers,
      });
      const warning = newQuiz.assignment?.is_published
        ? await publishedDraftWarning(newQuiz.id)
        : {};
      return new Response(
        JSON.stringify({ success: 'Quiz created successfully', quizId: newQuiz.id, ...warning }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    },

    async updateQuiz() {
      // A teaching assistant saves content and the name; any assignment field
      // in the body (module, opens, due, closes, weight, tokens, published, or
      // the old flat due date, weight and status), or an author setting (the
      // number of questions, max attempts, grading strategy, hint cost or
      // answers per question), refuses the whole save.
      if (
        !canAuthor &&
        (quizAssignmentKeysIn(data).length > 0 || quizAuthorSettingKeysIn(data).length > 0)
      ) {
        return authorOnly();
      }
      if (!(await loadQuizInClassroom(data.id))) return notFound();
      const repository = await resolveRepositoryId(data.repositoryId);
      if (!repository.ok) return notFound();
      try {
        await ClassmojiService.quiz.update(data.id, data);
      } catch (error) {
        if (isSourceMaterialRefusal(error)) return sourceMaterialRefused(error);
        if (isExcludedPathsRefusal(error)) return excludedPathsRefused(error);
        if (isStatusChangeRefusal(error)) return statusChangeRefused(error);
        if (isAssignmentRefusal(error)) return assignmentRefused(error);
        throw error;
      }
      await audit('UPDATE', data.id, {
        tool: 'web:quizzes.update',
        // Field NAMES only. The body carries system and rubric prompts, which
        // are long free text and do not belong in an audit payload.
        fields: Object.keys(data).filter(key => key !== '_action' && key !== 'id'),
        // A short boolean, so its value too, as the service stores it. The form
        // sends it only while its switch is shown, so `fields` naming it does
        // not mean it changed.
        ...(data.codeSandboxEnabled !== undefined
          ? { code_sandbox_enabled: data.codeSandboxEnabled === true }
          : {}),
        // Short numbers too, as stored: the service took them only as whole
        // numbers in range (a number or its text), so Number() is the value.
        ...(data.hintCost !== undefined ? { hint_cost: Number(data.hintCost) } : {}),
        ...(data.maxAnswers !== undefined ? { max_answers: Number(data.maxAnswers) } : {}),
      });
      const warning =
        data.assignment?.isPublished === true ? await publishedDraftWarning(data.id) : {};
      return new Response(JSON.stringify({ success: 'Quiz updated successfully', ...warning }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },

    async deleteQuiz() {
      // Deleting takes the quiz's assignment and every attempt with it (D-C).
      if (!canAuthor) return authorOnly();
      const quiz = await loadQuizInClassroom(data.id);
      if (!quiz) return notFound();
      await ClassmojiService.quiz.delete(data.id);
      await audit('DELETE', data.id, { tool: 'web:quizzes.delete', name: quiz.name });
      return new Response(JSON.stringify({ success: 'Quiz deleted successfully' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },

    async publishQuiz() {
      if (!canAuthor) return authorOnly();
      const quiz = await loadQuizInClassroom(data.id);
      if (!quiz) return notFound();
      // Publishes the quiz's assignment: the one publish function, which
      // tells the class once (where quizzes show, and once the quiz is open).
      try {
        await ClassmojiService.quiz.publish(data.id);
      } catch (error) {
        if (isAssignmentRefusal(error)) return assignmentRefused(error);
        throw error;
      }
      await audit('UPDATE', data.id, { tool: 'web:quizzes.publish', published: true });
      // Publishing does not change the material, so the row read above says.
      const warning = allSourceMaterialDraft(quiz)
        ? { warning: SOURCE_MATERIAL_DRAFT_WARNING }
        : {};
      return new Response(JSON.stringify({ success: 'Quiz published successfully', ...warning }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },

    async closeQuiz() {
      if (!canAuthor) return authorOnly();
      if (!(await loadQuizInClassroom(data.id))) return notFound();
      // Sets the assignment's closesAt to now: no new attempt starts from
      // here on, but one already under way may still finish (the attempt
      // service's own gate, not this route's).
      try {
        await ClassmojiService.quiz.update(data.id, {
          assignment: { closesAt: new Date().toISOString() },
        });
      } catch (error) {
        if (isStatusChangeRefusal(error)) return statusChangeRefused(error);
        if (isAssignmentRefusal(error)) return assignmentRefused(error);
        throw error;
      }
      await audit('UPDATE', data.id, { tool: 'web:quizzes.close', fields: ['closesAt'] });
      return new Response(JSON.stringify({ success: 'Quiz closed successfully' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },

    async updateWeight() {
      if (!canAuthor) return authorOnly();
      if (!(await loadQuizInClassroom(data.id))) return notFound();
      // The weight is the quiz's assignment's.
      try {
        await ClassmojiService.quiz.update(data.id, { assignment: { weight: data.weight } });
      } catch (error) {
        if (isAssignmentRefusal(error)) return assignmentRefused(error);
        throw error;
      }
      await audit('UPDATE', data.id, {
        tool: 'web:quizzes.update_weight',
        fields: ['weight'],
        weight: data.weight,
      });
      return new Response(JSON.stringify({ success: 'Quiz weight updated successfully' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },

    async clearMyAttempts() {
      // Takes no id from the body: the service scopes the delete by BOTH the
      // caller's user id and this classroom, so there is nothing here for a
      // request body to redirect at another classroom.
      const result = await ClassmojiService.quizAttempt.clearForUser(userId, classroom.id);
      // Classroom-wide clear of the caller's OWN preview attempts, so it is not
      // keyed on any one quiz — the classroom is the affected resource.
      // Nothing deleted, nothing to record.
      if (result.deletedCount > 0) {
        await audit('DELETE', classroom.id, {
          tool: 'web:quizzes.clear_my_attempts',
          scope: 'classroom',
          deleted_count: result.deletedCount,
        });
      }
      return new Response(
        JSON.stringify({
          success: `Cleared ${result.deletedCount} quiz attempt(s)`,
          deletedCount: result.deletedCount,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    },
  } satisfies Record<QuizAction, () => Promise<unknown>>);
};

// Published=Mint, Scheduled=Indigo, Draft=Honey, Closed=Neutral,
// No module=Rose — the shared chip color system's hues (components.css),
// not antd's own green/blue/orange/default/red presets.
const STATUS_TAGS: Record<QuizListStatus, { hue: PillHue; text: string }> = {
  PUBLISHED: { hue: 'mint', text: 'Published' },
  SCHEDULED: { hue: 'indigo', text: 'Scheduled' },
  DRAFT: { hue: 'honey', text: 'Draft' },
  CLOSED: { hue: 'neutral', text: 'Closed' },
  NO_MODULE: { hue: 'rose', text: 'No module' },
};

export default function AdminQuizzes({ loaderData }: Route.ComponentProps) {
  const { quizzes, canAuthor } = loaderData;
  const fetcher = useFetcher();
  // eslint-disable-next-line no-unused-vars -- pre-existing, kept as found when lint moved to oxlint
  const { terms } = useGitWeb();
  const navigate = useNavigate();
  const { class: classSlug } = useParams();
  const callout = useCallout();

  // A publish whose source material is all still draft succeeds with a
  // warning; a refused action (publish, weight, delete) says why.
  useEffect(() => {
    if (fetcher.state !== 'idle') return;
    if (typeof fetcher.data?.error === 'string') {
      callout.show({ variant: 'error', title: fetcher.data.error });
    } else if (fetcher.data?.warning) {
      callout.show({ variant: 'info', title: fetcher.data.warning });
    }
    // `callout` is stable per CalloutProvider.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.state, fetcher.data]);
  // Served under every prefix this route's gate allows (/admin, /teacher and
  // /assistant), so links stay on the prefix the user arrived on. What the
  // screen offers follows the viewer's role, not the prefix: the owner and
  // teachers get create, weight, publish and delete; everyone gets view and
  // edit (an assistant's edit saves content only).
  const rolePrefix = useLocation().pathname.split('/')[1];

  // "New quiz" and "Edit" open in place, in the drawer below, rather than
  // navigating away to the quiz-form route (still reachable directly, for a
  // bookmarked link).
  const [creatingQuiz, setCreatingQuiz] = useState(false);
  const [editingQuizId, setEditingQuizId] = useState<string | null>(null);
  const closeQuizForm = () => {
    setCreatingQuiz(false);
    setEditingQuizId(null);
  };

  const handleEditQuiz = (quiz: AdminQuiz) => {
    setEditingQuizId(quiz.id);
  };

  const handleDeleteQuiz = (quizId: string) => {
    fetcher.submit(
      { _action: 'deleteQuiz', id: quizId },
      { method: 'POST', encType: 'application/json' }
    );
  };

  const handleUpdateWeight = (
    quizId: string | number,
    weight: string | number | null | undefined
  ) => {
    fetcher.submit(
      {
        _action: 'updateWeight',
        id: String(quizId),
        weight: Number(weight ?? 0),
      },
      { method: 'POST', encType: 'application/json' }
    );
  };

  const handlePublishQuiz = (quizId: string) => {
    fetcher.submit(
      { _action: 'publishQuiz', id: quizId },
      { method: 'POST', encType: 'application/json' }
    );
  };

  const handleCloseQuiz = (quizId: string) => {
    fetcher.submit(
      { _action: 'closeQuiz', id: quizId },
      { method: 'POST', encType: 'application/json' }
    );
  };

  const handleClearMyAttempts = () => {
    fetcher.submit({ _action: 'clearMyAttempts' }, { method: 'POST', encType: 'application/json' });
  };

  const handleViewQuiz = (quiz: AdminQuiz) => {
    navigate(`/${rolePrefix}/${classSlug}/quizzes/${quiz.id}`);
  };

  const { columnWidths, containerProps, overlayProps } = useProportionalTable({
    weights: QUIZ_COLUMN_WEIGHTS,
    mins: QUIZ_COLUMN_MINS,
    // Quiz Name's share once the table's at its floor: close to its own
    // real minimum, not its usual ~2x-of-the-rest share — that extra share
    // only makes sense as a slice of room to spread around, which there's
    // none of left once every column is already down at its own floor.
    collapsedWeights: { name: 1.6 },
  });

  const columns: ColumnsType<AdminQuiz> = [
    {
      title: 'Quiz Name',
      dataIndex: 'name',
      key: 'name',
      width: columnWidths.name,
      sorter: (a: AdminQuiz, b: AdminQuiz) => a.name.localeCompare(b.name),
      render: (name: string, record: AdminQuiz) => (
        <CenteredCell
          main={
            <RowTitleLink
              data-testid="quiz-name-view"
              onClick={() => handleViewQuiz(record)}
              className="font-medium truncate min-w-0"
            >
              {name}
            </RowTitleLink>
          }
          extra={
            record.moduleTitle ? (
              <span className="text-xs text-ink-3 truncate min-w-0">{record.moduleTitle}</span>
            ) : undefined
          }
        />
      ),
    },
    {
      title: 'Weight',
      key: 'weight',
      width: columnWidths.weight,
      sorter: (a: AdminQuiz, b: AdminQuiz) => a.weight - b.weight,
      // The weight is the assignment's: editable once the quiz is in a module,
      // by the owner or a teacher.
      render: (quiz: AdminQuiz) =>
        canAuthor && quiz.moduleId ? (
          <EditableCell
            record={quiz}
            dataIndex="weight"
            onUpdate={handleUpdateWeight}
            format="number"
            min={0}
          />
        ) : (
          <Text>{`${quiz.weight}%`}</Text>
        ),
    },
    {
      title: 'Due Date',
      dataIndex: 'dueDate',
      key: 'dueDate',
      width: columnWidths.dueDate,
      sorter: (a: AdminQuiz, b: AdminQuiz) => {
        if (!a.dueDate) return 1;
        if (!b.dueDate) return -1;
        return new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime();
      },
      render: (dueDate: string | null) =>
        dueDate ? (
          <Text>{dayjs(dueDate).format('ddd MMM D, h:mm A')}</Text>
        ) : (
          <Text type="secondary">No due date</Text>
        ),
    },
    {
      title: 'Status',
      dataIndex: 'status',
      key: 'status',
      width: columnWidths.status,
      sorter: (a: AdminQuiz, b: AdminQuiz) => a.status.localeCompare(b.status),
      render: (status: QuizListStatus, record: AdminQuiz) => {
        const config = STATUS_TAGS[status] ?? STATUS_TAGS.DRAFT;
        const scheduled = status === 'SCHEDULED';
        return (
          <Pill hue={config.hue}>{scheduled ? scheduledLabel(record.releaseAt) : config.text}</Pill>
        );
      },
    },
    {
      title: 'Attempts',
      key: 'attempts',
      width: columnWidths.attempts,
      // Shown wherever there are attempts: a quiz unpublished or taken out
      // of its module keeps the attempts already made.
      render: (_: unknown, record: AdminQuiz) =>
        record.attemptsCount > 0 ? (
          <Space orientation="vertical" size={0}>
            <Text>{record.attemptsCount} attempts</Text>
            {record.avgEmoji && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                <span className="inline-flex items-center gap-1">
                  Avg: <Emoji emoji={record.avgEmoji} fontSize={14} />
                </span>
              </Text>
            )}
          </Space>
        ) : (
          <Text type="secondary">-</Text>
        ),
    },
    {
      title: 'Actions',
      key: 'actions',
      width: columnWidths.actions,
      render: (_: unknown, record: AdminQuiz) => (
        <TableActionButtons
          onEdit={() => handleEditQuiz(record)}
          onDelete={canAuthor ? () => handleDeleteQuiz(record.id) : undefined}
          deleteConfirmTitle="Delete Quiz"
          deleteConfirmDescription={deleteQuizCopy(record.moduleTitle)}
        >
          {/* Publish and Close now are mutually exclusive (DRAFT vs PUBLISHED),
              so a row never shows more than one of them: a plain swap, not an
              overflow menu, beside Edit and Delete. */}
          {canAuthor && record.status === 'DRAFT' && (
            <RowActionButton
              icon={IconSend}
              label="Publish"
              popconfirmProps={{
                title: 'Publish Quiz',
                description: publishQuizCopy(record.releaseAt),
                onConfirm: (e?: React.MouseEvent) => {
                  e?.stopPropagation();
                  handlePublishQuiz(record.id);
                },
                okText: 'Publish',
                cancelText: 'Cancel',
              }}
            />
          )}
          {canAuthor && record.status === 'PUBLISHED' && (
            <RowActionButton
              icon={IconLock}
              label="Close now"
              popconfirmProps={{
                title: 'Close Quiz Now',
                description: CLOSE_QUIZ_COPY,
                onConfirm: (e?: React.MouseEvent) => {
                  e?.stopPropagation();
                  handleCloseQuiz(record.id);
                },
                okText: 'Close now',
                cancelText: 'Cancel',
              }}
            />
          )}
        </TableActionButtons>
      ),
    },
  ];

  return (
    <div className="min-h-full relative">
      <Outlet />

      <div className="flex items-center justify-between gap-3 mt-2 mb-4">
        <PageTitle>Quizzes</PageTitle>

        <Space>
          <Popconfirm
            title="Clear All My Attempts"
            description="This will delete all your quiz attempts across all quizzes. This cannot be undone."
            onConfirm={handleClearMyAttempts}
            okText="Clear All"
            okButtonProps={{ danger: true, className: 'btn btn-sm btn-danger' }}
            cancelButtonProps={{ className: 'btn btn-sm' }}
            cancelText="Cancel"
            styles={{ root: { maxWidth: 300 } }}
          >
            <Button>
              <IconTrash size={16} />
              Clear My Attempts
            </Button>
          </Popconfirm>

          {canAuthor && <ButtonNew action={() => setCreatingQuiz(true)}>New quiz</ButtonNew>}
        </Space>
      </div>

      <QuizFormDrawer
        open={creatingQuiz || editingQuizId !== null}
        onClose={closeQuizForm}
        classSlug={classSlug!}
        quizId={editingQuizId}
      />

      <div className="rounded-2xl overflow-hidden bg-panel ring-1 ring-line min-h-[calc(100vh-10rem)] p-5 sm:p-6">
        {/* Quiz Name keeps a generous share (ellipsis past it) — collapsing
            to close to its own minimum once the table's at its floor, where
            there's no extra room left to spread around — while every other
            column takes its own fixed share of what's left. See
            .cm-proportional-table in global.css. */}
        <div {...containerProps}>
          <Table
            columns={columns}
            dataSource={quizzes as readonly AdminQuiz[]}
            rowKey={record => record.id}
            rowHoverable={false}
            size="middle"
            tableLayout="fixed"
            pagination={{
              pageSize: 25,
              showSizeChanger: true,
              showTotal: (total, range) => `${range[0]}-${range[1]} of ${total} quizzes`,
            }}
            locale={{
              emptyText: (
                <div className="text-center py-12 text-ink-3">
                  <div className="font-medium">No quizzes created yet</div>
                  {/* Only the owner and teachers create quizzes. */}
                  {canAuthor && (
                    <div className="text-sm">Create your first quiz to get started!</div>
                  )}
                </div>
              ),
            }}
          />
          <div {...overlayProps} />
        </div>
      </div>
    </div>
  );
}

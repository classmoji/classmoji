/**
 * Conversation storage and turn admission for quiz attempts served as chat
 * agents (`agent_runtime: 'trigger_chat'`).
 *
 * Admission is the one place a turn starts. Each admitted turn gets a fresh
 * `turn_fence` on the attempt; grading writes (quizGrading.service) carry the
 * fence they were handed and are refused once a newer turn holds the attempt.
 *
 * Messages live in `ai_conversation_messages` as UIMessage parts
 * (`format: 'ui_message_v1'`), upserted by `(conversation_id, ui_message_id)`,
 * never by a global id. Browser-supplied ids are restricted to
 * `[A-Za-z0-9_-]`; the server's own ids contain `:` so the two can never meet.
 *
 * A refused turn throws `QuizChatRefusal` with a `kind` (`temporary`: the
 * session stays open and a later turn may pass; `permanent`: the attempt can
 * take no more turns) and a `code`. Admission does not journal its own
 * refusals: the caller records them with `recordTurnRefused` and chooses the
 * copy the student sees.
 */

import { createHash } from 'node:crypto';
import { reportError } from '@classmoji/utils/error-report';
import getPrisma from '@classmoji/database';
import { isReleased } from '@classmoji/utils';
import { Prisma } from '@classmoji/database/client';
import {
  CodeSubmissionInputSchema,
  CodeSubmissionPartSchema,
  MAX_MESSAGE_CHARS,
  MAX_STUDENT_TURNS,
  buildTurnStatus,
  buttonActionFor,
  quizAnswerRules,
  containsReservedText,
  projectTranscript,
  quizStaffVisibility,
  quizVisibility,
  renderSubmissionForModel,
  replyShowsHint,
  reservedCheckText,
  sandboxProgressOf,
  withViewerMetadata,
  withoutServerMetadataKeys,
  type AttemptProgress,
  type CodeSubmissionInput,
  type CodeSubmissionPart,
  type QuizEvaluationRecordV2,
  type QuizUIMessage,
  type SandboxData,
  type SandboxMessage,
  type SandboxProgress,
} from '@classmoji/utils/quiz-agent';
import { AskMojiUsageSchema, type AskMojiUsage } from '@classmoji/utils/ask-moji';
import { quizzesEntitled } from './entitlement.service.ts';
import {
  CLIENT_MESSAGE_ID_PATTERN,
  MIN_TURN_INTERVAL_MS,
  QUIZ_REDELIVERY,
  classroomAllowsTurn,
  findStoredMessage,
  grantHolds as chatGrantHolds,
  grantSessionStands,
  isObject,
  nextCreatedAt,
  replyStateAfter,
  toUIMessage as storedToUIMessage,
  writeContextKey,
  type StoredMessageRow,
} from './chatShared.ts';
import {
  LOCKED_TX_OPTIONS,
  TRIGGER_CHAT_RUNTIME,
  appendEvent,
  attemptQuestionCount,
  completeAtTurnLimit,
  findEvent,
  readStoredResults,
  lockAttempt,
  newFence,
  progressOf,
  toJson,
  type LockedAttempt,
  type Tx,
} from './quizGrading.service.ts';
import { queueAttemptSync } from './ltiGradeQueue.ts';

// ─── Refusals ───────────────────────────────────────────────────────────────

export type QuizChatRefusalCode =
  | 'attempt_not_found'
  | 'wrong_runtime'
  | 'attempt_completed'
  | 'attempt_expired'
  | 'not_a_member'
  | 'quizzes_unavailable'
  | 'invalid_message'
  | 'message_conflict'
  | 'already_started'
  | 'classroom_locked'
  | 'classroom_unpublished'
  | 'quiz_unavailable'
  | 'session_ended'
  | 'reserved_text'
  | 'turn_limit'
  | 'too_fast'
  // A code submission (sandbox questions): no open sandbox, or not the one it
  // names (`sandbox_closed`); not a submission this attempt takes
  // (`invalid_submission`); text reserved for the server in its rendering
  // (`reserved_code`).
  | 'sandbox_closed'
  | 'invalid_submission'
  | 'reserved_code';

/** A refused turn. The caller picks the copy; `message` is for logs only. */
export class QuizChatRefusal extends Error {
  readonly kind: 'temporary' | 'permanent';
  readonly code: QuizChatRefusalCode;
  constructor(kind: 'temporary' | 'permanent', code: QuizChatRefusalCode) {
    super(`quiz chat turn refused: ${code}`);
    this.name = 'QuizChatRefusal';
    this.kind = kind;
    this.code = code;
  }
}

export const isQuizChatRefusal = (error: unknown): error is QuizChatRefusal =>
  error instanceof QuizChatRefusal ||
  (error instanceof Error &&
    error.name === 'QuizChatRefusal' &&
    'kind' in error &&
    'code' in error);

// ─── Constants ──────────────────────────────────────────────────────────────

/**
 * Longest student message admitted, in characters: the one copy the task's
 * `classifyIncoming` reads too (@classmoji/utils/quiz-agent `MAX_MESSAGE_CHARS`).
 */
export const MAX_STUDENT_MESSAGE_CHARS = MAX_MESSAGE_CHARS;

/**
 * The most student messages (button clicks included) one attempt admits
 * (@classmoji/utils/quiz-agent, shared with the screens that state it). The
 * turn that answers the last of them submits the attempt as it ends
 * (`submitAtMessageLimit`): the results recorded so far, every other question
 * counted as skipped (`completeAtTurnLimit`). A message after it is refused
 * for good (`turn_limit`), and completes the attempt the same way if it is
 * still open.
 */
export { MAX_STUDENT_TURNS };

/**
 * The shortest time between two admitted turns of one attempt, measured from
 * the previous admission (its journal row), not from the reply to it. The chat
 * sends nothing while a reply is running and a reply takes longer than this,
 * so only a scripted sender meets it. A message sent sooner is refused for
 * now (`too_fast`); the session stays open. One copy for every chat agent
 * (chatShared.ts).
 */
export { MIN_TURN_INTERVAL_MS };

/** Browser message ids. Server-made ids contain `:` and never match (chatShared.ts). */
export { CLIENT_MESSAGE_ID_PATTERN };

/** The hidden go-ahead that opens an attempt (today's opening turn). */
export const OPENING_TEXT = 'The student is ready. Begin.';
export const OPENING_MESSAGE_ID = 'server:opening';

/** The roles that may take a quiz, weakest first. */
const ALLOWED_ROLES = ['STUDENT', 'ASSISTANT', 'TEACHER', 'OWNER'] as const;
type AllowedRole = (typeof ALLOWED_ROLES)[number];

/**
 * Whether the classroom's status lets this role take a turn: the webapp's
 * mutation gate, restated in chatShared.ts (a parity test holds the two
 * together). The owner always may; anyone else only while the classroom is
 * ACTIVE (LOCKED and UNPUBLISHED are read-only).
 */
export { classroomAllowsTurn };

/**
 * Whether a student's message imitates the server's framing (a line opening
 * with SYSTEM NOTICE, SERVER NOTICE or CURRENT STATUS, or the marker's
 * "[[server-notice"). One copy of the rule, in @classmoji/utils/quiz-agent
 * (`reserved.ts`): admission runs it on a typed message and on a code
 * submission's rendering, the task on a sandbox's starter files.
 */
export { containsReservedText };

/** `ai_conversations.context.runtime`: the transport's cursors and opaque state. */
export type QuizChatRuntimeState = { cursors: unknown; state: unknown };

// ─── Helpers ────────────────────────────────────────────────────────────────

const toUIMessage = (row: StoredMessageRow): QuizUIMessage => storedToUIMessage<QuizUIMessage>(row);

/**
 * A part's readable text: a text part's text, or the feedback an accepted
 * offer_next_step carries (shown as the agent's message). A refused offer's
 * feedback was never shown, so it is not taken. The offer's
 * `expected_answer` is for staff only and is never taken.
 */
const partText = (p: unknown): string | null => {
  if (!isObject(p)) return null;
  if (p.type === 'text') return typeof p.text === 'string' ? p.text : null;
  if (p.type === 'tool-offer_next_step' && p.state === 'output-available') {
    const feedback = isObject(p.input) ? p.input.feedback : undefined;
    return typeof feedback === 'string' && feedback.trim() ? feedback : null;
  }
  return null;
};

const textOf = (parts: unknown): string =>
  (Array.isArray(parts) ? parts : [])
    .map(partText)
    .filter((t): t is string => t !== null)
    .join('\n\n');

/** The attempt's conversation, created on first use. Caller holds the attempt lock. */
const ensureConversation = async (tx: Tx, attempt: LockedAttempt): Promise<string> => {
  if (attempt.conversation_id) return attempt.conversation_id;
  const conversation = await tx.aIConversation.create({
    data: { type: 'QUIZ', user_id: attempt.user_id, classroom_id: attempt.quiz.classroom_id },
    select: { id: true },
  });
  await tx.quizAttempt.update({
    where: { id: attempt.id },
    data: { conversation_id: conversation.id },
  });
  attempt.conversation_id = conversation.id;
  return conversation.id;
};

/**
 * Pin the attempt's question count into `agent_config.questionCount` the first
 * time a turn is admitted, so an edit to the quiz mid-attempt does not change
 * how many questions this attempt asks. Merges with what is there (staff
 * previews keep `instructorRepoName`).
 *
 * The same first admission pins `agent_config.codeSandbox` from the quiz's
 * switch (`code_sandbox_enabled`): whether the agent may attach a code
 * sandbox and the student may submit code, fixed for the attempt's life like
 * its tool schema. An attempt pinned before the switch existed never gets the
 * key, so it never takes a code submission.
 *
 * It pins the quiz's answer rules too (`agent_config.hintCost`, `maxAnswers`):
 * what a hint costs on this attempt and how many answers a question takes.
 * An attempt pinned before they existed never gets them, so it keeps a hint
 * cost of 15 and no server answer limit (`attemptAnswerRules`).
 */
const pinnedAgentConfig = (
  attempt: LockedAttempt,
  questionCount: number
): Prisma.InputJsonValue | undefined => {
  const config = isObject(attempt.agent_config) ? attempt.agent_config : {};
  const pinned = config.questionCount;
  if (typeof pinned === 'number' && Number.isInteger(pinned) && pinned > 0) return undefined;
  const rules = quizAnswerRules(attempt.quiz);
  return toJson({
    ...config,
    questionCount,
    codeSandbox: attempt.quiz.code_sandbox_enabled === true,
    hintCost: rules.hintCost,
    maxAnswers: rules.maxAnswers,
  });
};

/** Whether an attempt's pinned config (or the one this admission pins) takes code submissions. */
const pinsCodeSandbox = (config: unknown): boolean =>
  isObject(config) && config.codeSandbox === true;

/**
 * Entitlement read before the row lock: it uses its own connection.
 * `quizzesEntitled`, not `quizzesVisible`: this runs inside the Trigger worker,
 * the quiz runtime itself, so whether the runtime is configured is not the
 * question here.
 */
const preflight = async (attemptId: string) => {
  const attempt = await getPrisma().quizAttempt.findUnique({
    where: { id: attemptId },
    select: { quiz: { select: { classroom_id: true } } },
  });
  if (!attempt) throw new QuizChatRefusal('permanent', 'attempt_not_found');
  let visible: boolean;
  try {
    visible = await quizzesEntitled(attempt.quiz.classroom_id);
  } catch (error: unknown) {
    // A failed lookup is not a verdict; the next turn tries again. The cause
    // is reported before the refusal replaces it.
    reportError(error, { surface: 'quiz_chat.entitlement', extra: { attemptId } });
    throw new QuizChatRefusal('temporary', 'quizzes_unavailable');
  }
  return { visible };
};

/**
 * Whether the attempt's chat grant (written by the webapp's session route
 * before it hands out a session token) still holds: it names the attempt's
 * owner in the quiz's classroom, and an impersonation behind it has not
 * expired (a grant that names one with no expiry does not hold). The web
 * sign-in session itself is not re-checked per turn (plan Q20/Q23).
 */
const grantHolds = (attempt: LockedAttempt, now: number): boolean =>
  chatGrantHolds(
    attempt.chat_grant,
    { userId: attempt.user_id, classroomId: attempt.quiz.classroom_id },
    now
  );

/**
 * Per-turn revalidation against the current state, the checks the previous
 * runtime ran on every message:
 * - the attempt exists on this runtime, is not completed and is before its
 *   deadline (permanent);
 * - its owner is still a member of the quiz's classroom with an allowed role
 *   (permanent); with several roles, the strongest one decides below;
 * - the chat grant still holds, and the launch session it was issued under
 *   still stands (temporary: the session route writes a new one);
 * - the classroom's status lets that role act (temporary: LOCKED or
 *   UNPUBLISHED can be lifted);
 * - a student's quiz is still open to them (temporary): its assignment is
 *   published and past its Opens date, or, for a quiz in no module, the quiz
 *   is not back in DRAFT. The close date stops new attempts only
 *   (quizAttempt.service `createNew`), so an attempt already under way goes
 *   on to its end;
 * - quizzes are visible in the classroom (temporary).
 */
const revalidate = async (
  tx: Tx,
  attempt: LockedAttempt | null,
  visible: boolean
): Promise<LockedAttempt> => {
  if (!attempt) throw new QuizChatRefusal('permanent', 'attempt_not_found');
  if (attempt.agent_runtime !== TRIGGER_CHAT_RUNTIME) {
    throw new QuizChatRefusal('permanent', 'wrong_runtime');
  }
  if (attempt.completed_at) throw new QuizChatRefusal('permanent', 'attempt_completed');
  const now = Date.now();
  if (attempt.session_expires_at && attempt.session_expires_at.getTime() <= now) {
    throw new QuizChatRefusal('permanent', 'attempt_expired');
  }
  const memberships = await tx.classroomMembership.findMany({
    where: {
      classroom_id: attempt.quiz.classroom_id,
      user_id: attempt.user_id,
      role: { in: [...ALLOWED_ROLES] },
    },
    select: { role: true },
  });
  if (memberships.length === 0) throw new QuizChatRefusal('permanent', 'not_a_member');
  const role = memberships
    .map(m => m.role as AllowedRole)
    .reduce((a, b) => (ALLOWED_ROLES.indexOf(b) > ALLOWED_ROLES.indexOf(a) ? b : a));
  if (
    !grantHolds(attempt, now) ||
    !(await grantSessionStands(tx, attempt.chat_grant, {
      userId: attempt.user_id,
      classroomId: attempt.quiz.classroom_id,
    }))
  ) {
    throw new QuizChatRefusal('temporary', 'session_ended');
  }
  const status = attempt.quiz.classroom.status;
  if (!classroomAllowsTurn({ status, role })) {
    throw new QuizChatRefusal(
      'temporary',
      status === 'LOCKED' ? 'classroom_locked' : 'classroom_unpublished'
    );
  }
  if (role === 'STUDENT') {
    const assignment = attempt.quiz.assignment;
    const open = assignment
      ? assignment.is_published && isReleased(assignment.release_at, now)
      : attempt.quiz.status !== 'DRAFT';
    if (!open) throw new QuizChatRefusal('temporary', 'quiz_unavailable');
  }
  if (!visible) throw new QuizChatRefusal('temporary', 'quizzes_unavailable');
  return attempt;
};

/**
 * The student messages the attempt has admitted, read from the journal
 * (`input_admitted` rows of kind `message`; the begin action is not one, a
 * refused message never has a row). Under the attempt row lock it holds
 * across processes. The count never goes down.
 */
const admittedStudentMessages = (
  db: Pick<Tx, 'quizAttemptEvent'>,
  attemptId: string
): Promise<number> =>
  db.quizAttemptEvent.count({
    where: {
      attempt_id: attemptId,
      type: 'input_admitted',
      payload: { path: ['kind'], equals: 'message' },
    },
  });

/** The messages an attempt that has admitted `admitted` can still take, never below 0. */
const messagesLeftAfter = (admitted: number): number => Math.max(MAX_STUDENT_TURNS - admitted, 0);

/**
 * Refuse a new student message sent less than `MIN_TURN_INTERVAL_MS` after
 * the attempt's previous admission (a message or the begin action):
 * `too_fast`, temporary. A refused message is not an admission, so it does
 * not restart the wait. A re-delivered message is not checked: it is not a
 * new turn.
 */
const checkTurnPace = async (tx: Tx, attemptId: string, now: Date): Promise<void> => {
  const previous = await tx.quizAttemptEvent.findFirst({
    where: { attempt_id: attemptId, type: 'input_admitted' },
    orderBy: { seq: 'desc' },
    select: { created_at: true },
  });
  if (previous && now.getTime() - previous.created_at.getTime() < MIN_TURN_INTERVAL_MS) {
    throw new QuizChatRefusal('temporary', 'too_fast');
  }
};

/**
 * The action a new message's text names: a button's text, trimmed and in any
 * case (a typed "Next" is the Next button), whatever came before it (a click
 * after a side question is the same click). A re-delivered message keeps the
 * action journalled when it was first admitted.
 */
const actionFor = buttonActionFor;

// ─── Code sandboxes ─────────────────────────────────────────────────────────

/** JSON with every object's keys sorted, at every level: the same bytes for the same value. */
const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    isObject(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map(k => [k, v[k]])
        )
      : v
  );

/** sha256 of a submission's canonical JSON: what a re-delivery is matched by. */
const submissionDigest = (input: CodeSubmissionInput): string =>
  createHash('sha256').update(canonicalJson(input)).digest('hex');

type SandboxReader = Pick<Tx, 'quizAttemptEvent' | 'aIConversationMessage'>;

type SandboxAttempt = Pick<
  LockedAttempt,
  'id' | 'conversation_id' | 'questions_asked' | 'question_results_json' | 'agent_config'
> & { quiz: Pick<LockedAttempt['quiz'], 'question_count'> };

/** Whether a stored part is question n's card, as present_question returned it. */
const isCardPart = (p: unknown, n: number) =>
  isObject(p) &&
  p.type === 'tool-present_question' &&
  p.state === 'output-available' &&
  isObject(p.output) &&
  p.output.question_number === n;

/**
 * The open question's sandboxes (`sandboxProgressOf`, the one rule the chat
 * runs too), worked out from the attempt's own rows, or null when no
 * question is open. Read through `db`: admission passes its transaction, so
 * the rows are read under the attempt lock.
 *
 * The open question is the last one presented (`questions_asked`); its
 * result in the stored projection closes it, whatever the rows say. Only the
 * rows from the turn that presented it on are read, oldest first: the student
 * message that turn answered (its journal row's `input_message_id`, the
 * hidden opening for the begin turn) and every row after it, the way the
 * model sees them (a partial reply as `partialParts` keeps it). A card the
 * rows lost (a turn whose reply was never saved) is taken from the journal,
 * as `presentQuestion` stored it, right after that student message.
 */
const sandboxProgressFor = async (
  db: SandboxReader,
  attempt: SandboxAttempt
): Promise<SandboxProgress | null> => {
  const n = attempt.questions_asked ?? 0;
  if (n < 1 || !attempt.conversation_id) return null;
  const finalized = readStoredResults(attempt.question_results_json, attemptQuestionCount(attempt));
  if (finalized.some(r => r.question_num === n)) return null;

  const card = await db.quizAttemptEvent.findFirst({
    where: {
      attempt_id: attempt.id,
      type: 'question_presented',
      payload: { path: ['question_number'], equals: n },
    },
    orderBy: { seq: 'asc' },
    select: { input_message_id: true, payload: true },
  });
  const from = card
    ? await db.aIConversationMessage.findUnique({
        where: {
          conversation_id_ui_message_id: {
            conversation_id: attempt.conversation_id,
            ui_message_id: card.input_message_id ?? OPENING_MESSAGE_ID,
          },
        },
        select: { created_at: true },
      })
    : null;
  const rows = await db.aIConversationMessage.findMany({
    where: {
      conversation_id: attempt.conversation_id,
      format: 'ui_message_v1',
      ui_message_id: { not: null },
      ...(from ? { created_at: { gte: from.created_at } } : {}),
    },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    select: { role: true, parts: true, final: true },
  });
  const messages: SandboxMessage[] = [];
  for (const row of rows) {
    if (row.role === 'ASSISTANT' && !row.final) {
      const parts = partialParts(row.parts, stoppedByStudent(row.parts));
      if (parts.length > 0) messages.push({ role: row.role, parts });
      continue;
    }
    messages.push({ role: row.role, parts: Array.isArray(row.parts) ? row.parts : [] });
  }
  const output = isObject(card?.payload) ? card.payload.output : undefined;
  if (isObject(output) && !messages.some(m => (m.parts ?? []).some(p => isCardPart(p, n)))) {
    messages.splice(from ? 1 : 0, 0, {
      role: 'ASSISTANT',
      parts: [{ type: 'tool-present_question', state: 'output-available', output }],
    });
  }
  const progress = sandboxProgressOf(messages);
  return progress?.question_number === n ? progress : null;
};

/**
 * The sandbox a hint reply carries if it is written now (`nextHint`, a
 * `data-sandbox` part's data): the card's template and opening file, seeded
 * from the student's last standing submission for the open question, with
 * the next attempt's id. The task's loop writes it under the hint of a Try
 * again turn (apps/ai-agent, src/trigger/quiz/loop.ts). Null when no question is
 * open, when its card has no sandbox, when a sandbox of it is still open (one
 * not yet answered by a standing submission), and for an attempt not pinned
 * with code sandboxes or already complete. A read only; no lock.
 */
export const sandboxStateOf = async (
  attemptId: string
): Promise<{ nextHint: SandboxData | null }> => {
  const prisma = getPrisma();
  const attempt = await prisma.quizAttempt.findUnique({
    where: { id: attemptId },
    select: {
      id: true,
      conversation_id: true,
      questions_asked: true,
      question_results_json: true,
      agent_config: true,
      completed_at: true,
      quiz: { select: { question_count: true } },
    },
  });
  if (!attempt || attempt.completed_at || !pinsCodeSandbox(attempt.agent_config)) {
    return { nextHint: null };
  }
  const progress = await sandboxProgressFor(prisma, attempt);
  return { nextHint: progress?.next_hint ?? null };
};

// ─── Admission ──────────────────────────────────────────────────────────────

/**
 * An admitted (or re-delivered) student message: the turn's fence and input
 * id, and how many more messages the attempt admits after it. A code
 * submission also carries the text the model reads for it (`rendered`).
 */
type AdmittedMessage = {
  status: 'admitted' | 'redelivered';
  fence: string;
  inputMessageId: string;
  action?: 'next' | 'try_again';
  messagesLeft: number;
  rendered?: string;
};

/** What admission's transaction decided: a message, or the turn limit (the attempt completed). */
type AdmissionOutcome = AdmittedMessage | { status: 'turn_limit' };

/**
 * A student message as admission takes it: typed text, or a code submission
 * (`data-code-submission`), which the task passes as it came from the
 * browser and admission validates.
 */
export type StudentMessageInput =
  | { id: string; text: string }
  | { id: string; submission: unknown };

/**
 * The checks a message passes before admission looks for an earlier
 * admission of its id: a well-formed id, then for text a non-empty message
 * within the length cap and no text reserved for the server; for a code
 * submission its shape and caps (`CodeSubmissionInputSchema`, else
 * `invalid_submission`), no reserved text in its rendering (every file,
 * console line and error rendered as the model would read it, prefixes
 * included: `reservedCheckText`, else `reserved_code`), and its digest.
 */
const checkedMessage = (
  message: StudentMessageInput | undefined
):
  | { kind: 'text'; id: string; text: string }
  | { kind: 'code'; id: string; input: CodeSubmissionInput; digest: string } => {
  const { id } = message ?? ({} as { id?: unknown });
  if (typeof id !== 'string' || !CLIENT_MESSAGE_ID_PATTERN.test(id)) {
    throw new QuizChatRefusal('temporary', 'invalid_message');
  }
  if (message && 'submission' in message) {
    // A parse that throws is refused like one that fails, and logged by its
    // class only (never the submission, or the error's text, which can quote it).
    let parsed: ReturnType<typeof CodeSubmissionInputSchema.safeParse> | null = null;
    try {
      parsed = CodeSubmissionInputSchema.safeParse(message.submission);
    } catch (error: unknown) {
      console.warn(
        '[quiz-chat] code submission check threw:',
        error instanceof Error ? error.name : typeof error
      );
      parsed = null;
    }
    if (!parsed?.success) throw new QuizChatRefusal('temporary', 'invalid_submission');
    if (containsReservedText(reservedCheckText(parsed.data))) {
      throw new QuizChatRefusal('temporary', 'reserved_code');
    }
    return { kind: 'code', id, input: parsed.data, digest: submissionDigest(parsed.data) };
  }
  const text = (message as { text?: unknown } | undefined)?.text;
  if (
    typeof text !== 'string' ||
    text.trim().length === 0 ||
    text.length > MAX_STUDENT_MESSAGE_CHARS
  ) {
    throw new QuizChatRefusal('temporary', 'invalid_message');
  }
  if (containsReservedText(text)) throw new QuizChatRefusal('temporary', 'reserved_text');
  return { kind: 'text', id, text };
};

/**
 * A new code submission as the server stores it, checked against the
 * attempt's own rows under the lock: the attempt is pinned with code
 * sandboxes (else `invalid_submission`); the sandbox it names is the open
 * one (`sandboxProgressFor`; else `sandbox_closed`); its files are exactly
 * that sandbox's paths and at least one differs from its seed (else
 * `invalid_submission`). The server sets the question, the attempt, the base
 * it was compared with, the template and the changed files; of the browser's
 * input only the files, console, errors, `timed_out` and the checked id are
 * kept.
 */
const admittedSubmission = async (
  tx: Tx,
  attempt: LockedAttempt,
  input: CodeSubmissionInput,
  pinnedConfig: unknown
): Promise<CodeSubmissionPart> => {
  if (!pinsCodeSandbox(pinnedConfig)) throw new QuizChatRefusal('temporary', 'invalid_submission');
  const sandboxes = await sandboxProgressFor(tx, attempt);
  const open = sandboxes?.open;
  if (!sandboxes || !open || open.id !== input.sandbox_id) {
    throw new QuizChatRefusal('temporary', 'sandbox_closed');
  }
  const paths = Object.keys(open.files).sort();
  const sent = Object.keys(input.files).sort();
  if (paths.length !== sent.length || paths.some((p, i) => p !== sent[i])) {
    throw new QuizChatRefusal('temporary', 'invalid_submission');
  }
  // Byte for byte, as the chat's `filesDiffer` compares (a sandbox carries no
  // /package.json, the one file it reads loosely).
  const changed = paths.filter(p => input.files[p] !== open.files[p]);
  if (changed.length === 0) throw new QuizChatRefusal('temporary', 'invalid_submission');
  const part = CodeSubmissionPartSchema.safeParse({
    ...input,
    question_number: sandboxes.question_number,
    attempt: sandboxes.next_attempt,
    base_attempt: open.seeded_from,
    template: open.template,
    changed_files: changed,
  });
  if (!part.success) throw new QuizChatRefusal('temporary', 'invalid_submission');
  return part.data;
};

/**
 * Admit one student message, in one transaction under the attempt row lock:
 * revalidation, then the message's own checks (`checkedMessage`: a
 * well-formed id; non-empty text within the length cap and no text reserved
 * for the server, `reserved_text`; or a code submission of the right shape
 * whose rendering holds no reserved text, `invalid_submission` /
 * `reserved_code`), then:
 *
 * - the latest admitted id with the same text, or the same submission (its
 *   digest in the journal), is a re-delivery: a fresh fence, no new row
 *   (`status: 'redelivered'`), unless its turn already saved a partial reply
 *   (stopped or failed), which is refused. A submission's open sandbox is
 *   never checked again, so a message admitted once is never refused
 *   `sandbox_closed`;
 * - an id already used with different text or code, text on a code id or
 *   code on a text id, or an older admitted id, is refused
 *   (`message_conflict`);
 * - a new message once the attempt has admitted `MAX_STUDENT_TURNS` is refused
 *   for good (`turn_limit`). The turn that answered the last admitted message
 *   has normally submitted the attempt already (`submitAtMessageLimit`); if it
 *   is still open, this completes it (`completeAtTurnLimit`: the results
 *   recorded so far, every other question skipped), committed before the
 *   refusal is thrown;
 * - a new message within `MIN_TURN_INTERVAL_MS` of the previous admission is
 *   refused for now (`too_fast`);
 * - a new code submission is checked against the attempt's rows
 *   (`admittedSubmission`: the pin, the open sandbox, its files);
 * - otherwise the user row is written with parts `[student text, turn status]`
 *   (`metadata.hiddenPartIndexes: [1]`, and `action` when the text is a
 *   button's), or for a code submission `[the submission, its rendering for
 *   the model, turn status]` (`hiddenPartIndexes: [1, 2]`: the viewer sees
 *   the submission alone, the model reads the two texts; every stored user
 *   row keeps a text part, as a user message with none reaches the model
 *   empty), an `input_admitted` journal row (a submission's carries its
 *   sandbox id and digest, no action: it is an answer), and a fresh fence.
 *
 * Either way it returns `messagesLeft`: the messages the attempt admits after
 * this one, from the journal count (a re-delivery adds nothing to it), and
 * for a code submission the stored rendering (`rendered`).
 */
export const admitStudentMessage = async (i: {
  attemptId: string;
  message: StudentMessageInput;
  runId: string;
}): Promise<AdmittedMessage> => {
  const { visible } = await preflight(i.attemptId);
  const outcome = await getPrisma().$transaction(async (tx): Promise<AdmissionOutcome> => {
    const attempt = await revalidate(tx, await lockAttempt(tx, i.attemptId), visible);

    const message = checkedMessage(i.message);
    const { id } = message;

    const questionCount = attemptQuestionCount(attempt);
    const fence = newFence();
    const now = new Date();
    const agentConfig = pinnedAgentConfig(attempt, questionCount);

    const existing = await findEvent(tx, attempt.id, id);
    if (existing) {
      // Only the latest admitted message can be re-delivered (its turn is the
      // one a retried run is still answering); an older one is a conflict.
      const latest = await tx.quizAttemptEvent.findFirst({
        where: { attempt_id: attempt.id, type: 'input_admitted' },
        orderBy: { seq: 'desc' },
        select: { seq: true },
      });
      if (
        existing.type !== 'input_admitted' ||
        latest?.seq !== existing.seq ||
        !attempt.conversation_id
      ) {
        throw new QuizChatRefusal('temporary', 'message_conflict');
      }
      const row = await findStoredMessage(tx, attempt.conversation_id, id);
      const parts = Array.isArray(row?.parts) ? row.parts : [];
      const stored = parts[0];
      const payload = isObject(existing.payload) ? existing.payload : {};
      const sameMessage =
        message.kind === 'text'
          ? isObject(stored) && stored.type === 'text' && stored.text === message.text
          : isObject(stored) &&
            stored.type === 'data-code-submission' &&
            isObject(payload.code) &&
            payload.code.digest === message.digest;
      if (!row || row.role !== 'USER' || !sameMessage) {
        throw new QuizChatRefusal('temporary', 'message_conflict');
      }
      // A turn that was stopped or failed after it began its reply (a partial
      // reply is saved) is not run again for the same message: what it
      // committed stands, and the student sends a new message. A turn that
      // wrote nothing yet (a crashed or handed-over run) is run again.
      const reply = await replyStateAfter(tx, attempt.conversation_id, row.created_at);
      if (QUIZ_REDELIVERY[reply] === 'refuse') {
        throw new QuizChatRefusal('temporary', 'message_conflict');
      }
      await tx.quizAttempt.update({
        where: { id: attempt.id },
        data: {
          turn_fence: fence,
          last_activity: now,
          ...(agentConfig ? { agent_config: agentConfig } : {}),
        },
      });
      const action =
        payload.action === 'next' || payload.action === 'try_again' ? payload.action : undefined;
      const rendered = isObject(parts[1]) ? parts[1].text : undefined;
      return {
        status: 'redelivered' as const,
        fence,
        inputMessageId: id,
        ...(action ? { action } : {}),
        messagesLeft: messagesLeftAfter(await admittedStudentMessages(tx, attempt.id)),
        ...(message.kind === 'code' && typeof rendered === 'string' ? { rendered } : {}),
      };
    }

    const conversationId = await ensureConversation(tx, attempt);
    const clash = await tx.aIConversationMessage.findUnique({
      where: {
        conversation_id_ui_message_id: { conversation_id: conversationId, ui_message_id: id },
      },
      select: { id: true },
    });
    if (clash) throw new QuizChatRefusal('temporary', 'message_conflict');
    const admittedBefore = await admittedStudentMessages(tx, attempt.id);
    if (admittedBefore >= MAX_STUDENT_TURNS) {
      await completeAtTurnLimit(tx, attempt, i.runId);
      return { status: 'turn_limit' as const };
    }
    await checkTurnPace(tx, attempt.id, now);

    const submission =
      message.kind === 'code'
        ? await admittedSubmission(tx, attempt, message.input, agentConfig ?? attempt.agent_config)
        : null;

    // The status the model reads with this message: progress as of now, with
    // this message's own action (not the previous turn's) as the last action.
    // A code submission is an answer, never a button.
    const action = message.kind === 'text' ? actionFor(message.text) : undefined;
    const { lastAction: _previous, ...current } = await progressOf(tx, attempt);
    const progress: AttemptProgress = { ...current, ...(action ? { lastAction: action } : {}) };
    const status = buildTurnStatus(progress);

    const rendered = submission ? renderSubmissionForModel(submission) : null;
    const stored =
      message.kind === 'text'
        ? {
            content: message.text,
            parts: [
              { type: 'text', text: message.text },
              { type: 'text', text: status },
            ],
            metadata: { hiddenPartIndexes: [1], ...(action ? { action } : {}) },
          }
        : {
            content: rendered as string,
            parts: [
              { type: 'data-code-submission', data: submission },
              { type: 'text', text: rendered },
              { type: 'text', text: status },
            ],
            metadata: { hiddenPartIndexes: [1, 2] },
          };

    await tx.aIConversationMessage.create({
      data: {
        conversation_id: conversationId,
        role: 'USER',
        content: stored.content,
        parts: toJson(stored.parts),
        metadata: toJson(stored.metadata),
        format: 'ui_message_v1',
        ui_message_id: id,
        final: true,
        provenance: 'student',
        contract_version: attempt.contract_version,
        created_at: await nextCreatedAt(tx, conversationId),
      },
    });
    await appendEvent(tx, attempt, {
      type: 'input_admitted',
      operationId: id,
      fence,
      inputMessageId: id,
      runId: i.runId,
      payload: toJson({
        kind: 'message',
        ...(action ? { action } : {}),
        ...(message.kind === 'code'
          ? { code: { sandbox_id: message.input.sandbox_id, digest: message.digest } }
          : {}),
      }),
    });
    await tx.quizAttempt.update({
      where: { id: attempt.id },
      data: {
        turn_fence: fence,
        last_activity: now,
        ...(agentConfig ? { agent_config: agentConfig } : {}),
      },
    });

    return {
      status: 'admitted' as const,
      fence,
      inputMessageId: id,
      ...(action ? { action } : {}),
      messagesLeft: messagesLeftAfter(admittedBefore + 1),
      ...(rendered !== null ? { rendered } : {}),
    };
  }, LOCKED_TX_OPTIONS);
  // Thrown only now, so the completion it follows is committed.
  if (outcome.status === 'turn_limit') {
    await queueAttemptSync(i.attemptId);
    throw new QuizChatRefusal('permanent', 'turn_limit');
  }
  return outcome;
};

/**
 * Submit the attempt once the turn that answered its last admitted message
 * (the `MAX_STUDENT_TURNS`th) has ended, however it ended (finished, failed or
 * stopped): the quiz agent calls this after the turn's reply is saved. In one
 * transaction under the attempt row lock, it changes nothing and returns null
 * when:
 * - the attempt is gone, on another runtime, or already complete (the turn's
 *   own evaluation, or the server's completion from the recorded results);
 * - a newer turn holds the attempt (`f.fence` is not its turn fence): that
 *   turn submits it when it ends;
 * - fewer than `MAX_STUDENT_TURNS` student messages are admitted (the journal's
 *   count, not the caller's).
 *
 * Otherwise it completes the attempt with `completeAtTurnLimit` (the results
 * recorded so far, every other question counted as skipped, the open one
 * included, `ended_by: 'turn_limit'`) and returns the evaluation record.
 */
export const submitAtMessageLimit = async (f: {
  attemptId: string;
  fence: string;
  inputMessageId: string | null;
  runId: string;
}): Promise<QuizEvaluationRecordV2 | null> => {
  const record = await getPrisma().$transaction(
    async (tx): Promise<QuizEvaluationRecordV2 | null> => {
      const attempt = await lockAttempt(tx, f.attemptId);
      if (!attempt || attempt.agent_runtime !== TRIGGER_CHAT_RUNTIME) return null;
      if (attempt.completed_at) return null;
      if (!f.fence || attempt.turn_fence !== f.fence) return null;
      if ((await admittedStudentMessages(tx, attempt.id)) < MAX_STUDENT_TURNS) return null;
      return completeAtTurnLimit(tx, attempt, f.runId, f.inputMessageId);
    },
    LOCKED_TX_OPTIONS
  );
  if (record) await queueAttemptSync(f.attemptId);
  return record;
};

/**
 * Admit the `begin` action: the same revalidation, refused once a question has
 * been presented, an `input_admitted` journal row
 * (`kind: 'action'`), and a fresh fence. No message is written; the caller
 * stores the hidden opening with `storeHiddenOpening`.
 */
export const admitAction = async (i: {
  attemptId: string;
  runId: string;
}): Promise<{
  fence: string;
}> => {
  const { visible } = await preflight(i.attemptId);
  return getPrisma().$transaction(async (tx): Promise<{ fence: string }> => {
    const attempt = await revalidate(tx, await lockAttempt(tx, i.attemptId), visible);
    if ((attempt.questions_asked ?? 0) > 0) {
      throw new QuizChatRefusal('temporary', 'already_started');
    }

    const fence = newFence();
    const agentConfig = pinnedAgentConfig(attempt, attemptQuestionCount(attempt));
    await appendEvent(tx, attempt, {
      type: 'input_admitted',
      operationId: `action:begin:${fence}`,
      fence,
      inputMessageId: null,
      runId: i.runId,
      payload: toJson({ kind: 'action', action: 'begin' }),
    });
    await tx.quizAttempt.update({
      where: { id: attempt.id },
      data: {
        turn_fence: fence,
        last_activity: new Date(),
        ...(agentConfig ? { agent_config: agentConfig } : {}),
      },
    });
    return { fence };
  }, LOCKED_TX_OPTIONS);
};

/**
 * The hidden opening user message (`metadata.hidden`): the go-ahead text plus
 * the turn status as a hidden second part. Stored once; later calls return the
 * stored message.
 */
export const storeHiddenOpening = (attemptId: string): Promise<QuizUIMessage> =>
  getPrisma().$transaction(async tx => {
    const attempt = await lockAttempt(tx, attemptId);
    if (!attempt) throw new QuizChatRefusal('permanent', 'attempt_not_found');
    if (attempt.agent_runtime !== TRIGGER_CHAT_RUNTIME) {
      throw new QuizChatRefusal('permanent', 'wrong_runtime');
    }
    const conversationId = await ensureConversation(tx, attempt);
    const existing = await tx.aIConversationMessage.findUnique({
      where: {
        conversation_id_ui_message_id: {
          conversation_id: conversationId,
          ui_message_id: OPENING_MESSAGE_ID,
        },
      },
      select: { ui_message_id: true, role: true, parts: true, metadata: true },
    });
    if (existing) return toUIMessage(existing);

    const progress = await progressOf(tx, attempt);
    const parts = [
      { type: 'text', text: OPENING_TEXT },
      { type: 'text', text: buildTurnStatus(progress) },
    ];
    const metadata = { hidden: true, hiddenPartIndexes: [1] };
    await tx.aIConversationMessage.create({
      data: {
        conversation_id: conversationId,
        role: 'USER',
        content: OPENING_TEXT,
        parts: toJson(parts),
        metadata: toJson(metadata),
        format: 'ui_message_v1',
        ui_message_id: OPENING_MESSAGE_ID,
        final: true,
        provenance: 'server_opening',
        contract_version: attempt.contract_version,
        created_at: await nextCreatedAt(tx, conversationId),
      },
    });
    return toUIMessage({
      ui_message_id: OPENING_MESSAGE_ID,
      role: 'USER',
      parts: parts as Prisma.JsonValue,
      metadata: metadata as Prisma.JsonValue,
    });
  }, LOCKED_TX_OPTIONS);

// ─── Assistant messages ─────────────────────────────────────────────────────

/**
 * Upsert an assistant message by `(conversation_id, ui_message_id)`. A partial
 * save (`final: false`) never overwrites a final one, and an id that belongs
 * to a non-assistant row is refused.
 *
 * `metadata.usage` (server-only, `QUIZ_SERVER_METADATA_KEYS`) is, after
 * every save, exactly `o.usage` when it is the usage shape
 * (`AskMojiUsageSchema`), else absent: an invalid one is dropped with a
 * warning and the reply saved without it, a `usage` inside `m.metadata` is
 * ignored, and an earlier save's usage never stays behind. Every other
 * metadata key is kept as before (the row's, then the message's).
 */
export const persistAssistantMessage = async (
  attemptId: string,
  m: QuizUIMessage,
  o: { final: boolean; provenance?: 'model' | 'server_completion'; usage?: AskMojiUsage }
): Promise<void> => {
  if (!m || m.role !== 'assistant' || typeof m.id !== 'string' || !m.id || m.id.length > 200) {
    throw new Error('persistAssistantMessage: expected an assistant message with an id');
  }
  const usage = o.usage === undefined ? undefined : AskMojiUsageSchema.safeParse(o.usage);
  if (usage && !usage.success) console.warn('[quizChat] usage dropped: not the usage shape');
  await getPrisma().$transaction(async tx => {
    const attempt = await lockAttempt(tx, attemptId);
    if (!attempt) throw new QuizChatRefusal('permanent', 'attempt_not_found');
    if (attempt.agent_runtime !== TRIGGER_CHAT_RUNTIME) {
      throw new QuizChatRefusal('permanent', 'wrong_runtime');
    }
    const conversationId = await ensureConversation(tx, attempt);
    const where = {
      conversation_id_ui_message_id: { conversation_id: conversationId, ui_message_id: m.id },
    };
    const existing = await tx.aIConversationMessage.findUnique({
      where,
      select: { role: true, final: true, metadata: true },
    });
    const parts = toJson(m.parts ?? []);
    const content = textOf(m.parts);
    /** `base` and the message's own keys, without any usage, then the validated one. */
    const metadataOver = (base: unknown): Record<string, unknown> => {
      const kept = {
        ...(isObject(base) ? base : {}),
        ...(isObject(m.metadata) ? m.metadata : {}),
      };
      return {
        ...(withoutServerMetadataKeys(kept) ?? {}),
        ...(usage?.success ? { usage: usage.data } : {}),
      };
    };

    if (existing) {
      if (existing.role !== 'ASSISTANT') {
        throw new Error('persistAssistantMessage: message id belongs to another message');
      }
      if (existing.final && !o.final) return;
      const next = metadataOver(existing.metadata);
      const metadata =
        Object.keys(next).length > 0
          ? toJson(next)
          : existing.metadata === null
            ? undefined
            : Prisma.DbNull;
      await tx.aIConversationMessage.update({
        where,
        data: { parts, content, final: o.final, ...(metadata ? { metadata } : {}) },
      });
      return;
    }
    const created = metadataOver(undefined);
    const metadata = Object.keys(created).length > 0 ? toJson(created) : undefined;
    await tx.aIConversationMessage.create({
      data: {
        conversation_id: conversationId,
        role: 'ASSISTANT',
        content,
        parts,
        ...(metadata ? { metadata } : {}),
        format: 'ui_message_v1',
        ui_message_id: m.id,
        final: o.final,
        provenance: o.provenance ?? 'model',
        contract_version: attempt.contract_version,
        created_at: await nextCreatedAt(tx, conversationId),
      },
    });
  }, LOCKED_TX_OPTIONS);
};

// ─── Reads ──────────────────────────────────────────────────────────────────

/** Tools whose successful call commits to the attempt (a card, a result, the buttons, the evaluation). */
const COMMITTED_TOOL_PARTS = new Set([
  'tool-present_question',
  'tool-record_question_result',
  'tool-offer_next_step',
  'tool-submit_quiz_evaluation',
]);

/** Data parts written from committed state (a result divider, a server evaluation). */
const COMMITTED_DATA_PARTS = new Set(['data-question-result', 'data-evaluation']);

/** A tool call the partial reply keeps: a committing tool's successful call. */
const isCommittedCall = (p: Record<string, unknown>) =>
  typeof p.type === 'string' && COMMITTED_TOOL_PARTS.has(p.type) && p.state === 'output-available';

/** Text the student was shown: a text part that is not blank. */
const isShownText = (p: Record<string, unknown>) =>
  p.type === 'text' && typeof p.text === 'string' && p.text.trim() !== '';

/**
 * Whether the student stopped a partial reply: it carries no notice and no
 * server evaluation. A turn that failed or ran out of time writes a notice
 * (`runQuizTurn` in the tasks package), and a turn the student stopped writes
 * none. The one failed turn without a notice is the server's completion after
 * a model error (a completed attempt takes no more messages), which carries
 * the evaluation it wrote instead.
 */
const stoppedByStudent = (parts: unknown) =>
  !(Array.isArray(parts) ? parts : []).some(
    p => isObject(p) && (p.type === 'data-notice' || p.type === 'data-evaluation')
  );

/**
 * What a partial reply keeps: the successful calls of the committing tools,
 * the data parts written from committed state, and, in each step (the parts
 * from one `step-start` to the next, the blocks the AI SDK turns into one
 * assistant message and its tool results) that holds a kept call, that
 * step's `step-start` and finished reasoning, so the call reaches the model
 * with the thinking that led to it. With `keepText` (a reply the student
 * stopped: `stoppedByStudent`) its text that is not blank stays too, with
 * its step's `step-start`, since that text reached the student: a hint cut
 * short stays on screen and in the model's history, and a Try again whose
 * reply had text counts as a hint (`replyShowsHint`). Without it (a failed
 * turn) the text is dropped. Other reasoning, failed or unfinished calls and
 * notices are dropped either way.
 *
 * A hint sandbox (`data-sandbox`, written just before the hint's first text)
 * stays exactly when what is kept shows a hint (`replyShowsHint`), the rule
 * the chat and the open-sandbox rule (`sandboxProgressOf`) read it by: with
 * the hint's text, never without it.
 */
const partialParts = (parts: unknown, keepText: boolean): unknown[] => {
  const steps: Record<string, unknown>[][] = [];
  for (const p of Array.isArray(parts) ? parts : []) {
    if (!isObject(p)) continue;
    if (p.type === 'step-start' || steps.length === 0) steps.push([]);
    steps[steps.length - 1].push(p);
  }
  const keep = (keepSandbox: boolean) =>
    steps.flatMap(step => {
      const callKept = step.some(isCommittedCall);
      const textKept = keepText && step.some(isShownText);
      return step.filter(
        p =>
          isCommittedCall(p) ||
          (typeof p.type === 'string' && COMMITTED_DATA_PARTS.has(p.type)) ||
          (textKept && isShownText(p)) ||
          ((callKept || textKept) && p.type === 'step-start') ||
          (callKept && p.type === 'reasoning' && p.state !== 'streaming') ||
          (keepSandbox && p.type === 'data-sandbox')
      );
    });
  const kept = keep(false);
  return replyShowsHint(kept) && steps.some(step => step.some(p => p.type === 'data-sandbox'))
    ? keep(true)
    : kept;
};

/**
 * The attempt's conversation as the model sees it: every UIMessage row in
 * order, with full parts (hidden ones included). A partial assistant message
 * (`final: false`, left by a turn that was stopped or failed) keeps what its
 * turn committed (`partialParts`): a card, a result, the buttons or the
 * evaluation the student was shown stay in the model's history (with the
 * reasoning of the step that made each call) and in the transcript. Its text
 * stays too when the student stopped the turn (`stoppedByStudent`), and is
 * dropped when the turn failed. A partial message left with nothing is left
 * out.
 */
export const loadCanonicalMessages = async (attemptId: string): Promise<QuizUIMessage[]> => {
  const attempt = await getPrisma().quizAttempt.findUnique({
    where: { id: attemptId },
    select: { conversation_id: true },
  });
  if (!attempt?.conversation_id) return [];
  const rows = await getPrisma().aIConversationMessage.findMany({
    where: {
      conversation_id: attempt.conversation_id,
      format: 'ui_message_v1',
      ui_message_id: { not: null },
    },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    select: { ui_message_id: true, role: true, parts: true, metadata: true, final: true },
  });
  const messages: QuizUIMessage[] = [];
  for (const row of rows) {
    if (row.role === 'ASSISTANT' && !row.final) {
      const parts = partialParts(row.parts, stoppedByStudent(row.parts));
      if (parts.length > 0)
        messages.push(toUIMessage({ ...row, parts: parts as Prisma.JsonValue }));
      continue;
    }
    messages.push(toUIMessage(row));
  }
  return messages;
};

/**
 * Who reads a transcript. `student`: the attempt's owner (staff previewing
 * included), who drives its chat and so gets what the live stream showed.
 * `staff`: staff reading someone else's attempt, who also see the answer each
 * offer_next_step call stated for staff (`expected_answer`).
 */
export type TranscriptViewer = 'student' | 'staff';

/**
 * The transcript a viewer gets: the canonical messages, projected for them,
 * each message's metadata cut to the viewer keys (`QUIZ_VIEWER_METADATA_KEYS`:
 * `action`) for either viewer, so the stored usage, or any key added later,
 * never reaches one.
 */
export const loadTranscriptForViewer = async (
  attemptId: string,
  viewer: TranscriptViewer = 'student'
): Promise<QuizUIMessage[]> =>
  projectTranscript(
    await loadCanonicalMessages(attemptId),
    viewer === 'staff' ? quizStaffVisibility : quizVisibility
  ).map(withViewerMetadata) as QuizUIMessage[];

/**
 * What the attempt drawer states about the message limit. An open attempt:
 * the messages it still admits (`MAX_STUDENT_TURNS` less the admitted ones,
 * never below 0), `endedBy: null`. A completed one admits none
 * (`messagesLeft: 0`, not counted), and `endedBy` is `'turn_limit'` when the
 * server submitted it at the limit (its `evaluation_completed` journal row
 * says so), else null. No lock: each value only ever moves one way.
 */
export const messageLimitOf = async (
  attemptId: string
): Promise<{ messagesLeft: number; endedBy: 'turn_limit' | null }> => {
  const prisma = getPrisma();
  const attempt = await prisma.quizAttempt.findUnique({
    where: { id: attemptId },
    select: { completed_at: true },
  });
  if (!attempt?.completed_at) {
    return {
      messagesLeft: messagesLeftAfter(await admittedStudentMessages(prisma, attemptId)),
      endedBy: null,
    };
  }
  const endedAtLimit = await prisma.quizAttemptEvent.findFirst({
    where: {
      attempt_id: attemptId,
      type: 'evaluation_completed',
      payload: { path: ['ended_by'], equals: 'turn_limit' },
    },
    select: { id: true },
  });
  return { messagesLeft: 0, endedBy: endedAtLimit ? 'turn_limit' : null };
};

/** `ai_conversations.context.runtime`, or null before the first save. */
export const readRuntimeState = async (attemptId: string): Promise<QuizChatRuntimeState | null> => {
  const attempt = await getPrisma().quizAttempt.findUnique({
    where: { id: attemptId },
    select: { conversation: { select: { context: true } } },
  });
  const context = attempt?.conversation?.context;
  const runtime = isObject(context) ? context.runtime : undefined;
  return isObject(runtime) ? (runtime as QuizChatRuntimeState) : null;
};

/** Replace `ai_conversations.context.runtime`, keeping every other context key. */
export const writeRuntimeState = async (
  attemptId: string,
  v: QuizChatRuntimeState
): Promise<void> => {
  await getPrisma().$transaction(async tx => {
    const attempt = await lockAttempt(tx, attemptId);
    if (!attempt) throw new QuizChatRefusal('permanent', 'attempt_not_found');
    const conversationId = await ensureConversation(tx, attempt);
    await writeContextKey(tx, conversationId, 'runtime', v);
  }, LOCKED_TX_OPTIONS);
};

// ─── Journal ────────────────────────────────────────────────────────────────

/** The shortest time between two `turn_refused` rows with the same code for one attempt. */
export const REFUSAL_JOURNAL_INTERVAL_MS = 60_000;

/**
 * Journal a refused turn (`turn_refused`, payload `{ code }` only), at most
 * once per code per attempt within `REFUSAL_JOURNAL_INTERVAL_MS`: a refusal
 * repeated sooner (messages sent in a burst) adds no row. No-op for an
 * unknown attempt.
 */
export const recordTurnRefused = async (
  attemptId: string,
  code: string,
  runId: string
): Promise<void> => {
  const stored = String(code).slice(0, 64);
  await getPrisma().$transaction(async tx => {
    const attempt = await lockAttempt(tx, attemptId);
    if (!attempt) return;
    const recent = await tx.quizAttemptEvent.findFirst({
      where: {
        attempt_id: attempt.id,
        type: 'turn_refused',
        payload: { path: ['code'], equals: stored },
        created_at: { gt: new Date(Date.now() - REFUSAL_JOURNAL_INTERVAL_MS) },
      },
      select: { id: true },
    });
    if (recent) return;
    await appendEvent(tx, attempt, {
      type: 'turn_refused',
      operationId: `refused:${newFence()}`,
      fence: attempt.turn_fence,
      runId,
      payload: toJson({ code: stored }),
    });
  }, LOCKED_TX_OPTIONS);
};

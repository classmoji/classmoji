/**
 * Grading for quiz attempts served as chat agents (`agent_runtime: 'trigger_chat'`).
 *
 * Every write here is one transaction that:
 *   1. locks the attempt row (`SELECT … FOR UPDATE`), so tool calls from a
 *      retried or superseded run serialize with the live one;
 *   2. returns the stored output when the operation id (the tool call id) is
 *      already in the journal, so an exact re-delivery writes nothing;
 *   3. checks the turn fence set at admission, so a superseded run cannot write;
 *   4. appends one `quiz_attempt_events` row next to the domain change it records.
 *
 * The model never supplies a score. `finalizeQuestion` derives the credit from
 * the answer levels and hint counts (`deriveResult`), and the emoji from the
 * classroom's own mapping. `question_results_json` stays the projection the
 * existing readers use; it carries the legacy keys (`attempts`,
 * `eventually_correct`, `credit_earned`, `emoji`, `recorded_at`) plus the new
 * ones. The per-answer breakdown stays in the journal only.
 *
 * Error messages go back to the model as the tool's error, so each one says
 * what would be accepted.
 */

import { randomUUID } from 'node:crypto';
import getPrisma from '@classmoji/database';
import type { Prisma, Role } from '@classmoji/database/client';
import { gradeToEmoji } from '@classmoji/utils';
import { quizScaleForClassroom } from './emojiMapping.service.ts';
import {
  NEXT_STEP_ACTIONS,
  QuizEvaluationFeedbackSchema,
  QuizEvaluationRecordV2Schema,
  QuestionCardSchema,
  RecordQuestionResultSchema,
  attemptAnswerRules,
  computeAttemptPercentages,
  deriveResult,
  gradeBandFor,
  replyShowsHint,
  type Answer,
  type AnswerRules,
  type AttemptProgress,
  type NextStepAction,
  type PresentQuestionOutput,
  type QuestionResultOutput,
  type QuizEvaluationFeedback,
  type QuizEvaluationRecordV2,
  type QuestionCard,
  type RecordQuestionResult,
  type SandboxSpec,
  type StoredQuestionResult,
} from '@classmoji/utils/quiz-agent';
import { resolveAttemptQuestionCount } from './quizAttempt.service.ts';
import type { AuditResourceType } from './auditResourceTypes.ts';
import { queueAttemptSync } from './ltiGradeQueue.ts';

// ─── Types ──────────────────────────────────────────────────────────────────

/** Identifies one tool write: the attempt, the turn it belongs to, the call. */
export type Fenced = {
  attemptId: string;
  /** The `turn_fence` admission handed this run. */
  fence: string;
  /** The tool call id: the operation id a re-delivery is recognized by. */
  toolCallId: string;
  /** The admitted student message this turn answers; null for the begin action. */
  inputMessageId: string | null;
  runId: string;
};

/**
 * What a completion's journal rows carry. The server's own completions may run
 * outside any turn: no tool call, and no run when nothing ran (an expired
 * attempt closed where it is met, `closeExpiredAttempt`).
 */
type CompletionCall = Omit<Fenced, 'toolCallId' | 'runId'> & {
  toolCallId?: string;
  runId: string | null;
};

export type { PresentQuestionOutput, QuestionResultOutput, StoredQuestionResult };

export type QuizGradingErrorCode =
  | 'attempt_not_found'
  | 'wrong_runtime'
  | 'stale_turn'
  | 'attempt_complete'
  | 'out_of_order'
  | 'invalid_input'
  | 'revision_refused'
  | 'already_recorded'
  | 'incomplete'
  | 'end_not_confirmed'
  | 'open_question_unrecorded'
  | 'operation_conflict'
  | 'answer_limit';

/** A refused grading write. `message` is written for the model. */
export class QuizGradingError extends Error {
  readonly code: QuizGradingErrorCode;
  constructor(code: QuizGradingErrorCode, message: string) {
    super(message);
    this.name = 'QuizGradingError';
    this.code = code;
  }
}

export const isQuizGradingError = (error: unknown): error is QuizGradingError =>
  error instanceof QuizGradingError ||
  (error instanceof Error && error.name === 'QuizGradingError' && 'code' in error);

// ─── Constants ──────────────────────────────────────────────────────────────

export const TRIGGER_CHAT_RUNTIME = 'trigger_chat';

/**
 * Q16, decided: a question's result is final once it is recorded (the student
 * moved on). A later record for it that differs from the stored one is
 * refused (`revision_refused`). Results written while this was on can still
 * carry `revised: true` and a `result_revised` journal row; they are read and
 * shown as stored.
 */
export const RESULT_REVISIONS_ALLOWED = false;

/** Operation id of the server completion (Q17). One completion per attempt. */
export const SERVER_COMPLETION_OPERATION_ID = 'completion:server';

/** Prisma's 5 s default is tight when another run holds the row lock. */
export const LOCKED_TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

export type QuizAttemptEventType =
  | 'input_admitted'
  | 'question_presented'
  | 'result_finalized'
  | 'result_revised'
  | 'evaluation_completed'
  | 'exploration_completed'
  | 'turn_refused'
  | 'answer_offered';

// ─── Shared transaction helpers (also used by quizChat.service) ─────────────

export type Tx = Prisma.TransactionClient;

const LOCKED_ATTEMPT_SELECT = {
  id: true,
  user_id: true,
  quiz_id: true,
  conversation_id: true,
  agent_runtime: true,
  contract_version: true,
  completed_at: true,
  // The expired close completes at the student's last activity, else this.
  started_at: true,
  session_expires_at: true,
  questions_asked: true,
  question_results_json: true,
  agent_config: true,
  turn_fence: true,
  evaluation_json: true,
  chat_grant: true,
  quiz: {
    select: {
      classroom_id: true,
      question_count: true,
      status: true,
      // Pinned into `agent_config.codeSandbox` at the first admission (quizChat.service).
      code_sandbox_enabled: true,
      // Pinned into `agent_config.hintCost` / `maxAnswers` at the first admission.
      hint_cost: true,
      max_answers: true,
      classroom: { select: { status: true } },
      // Turn admission reads whether the quiz is still open to a student.
      assignment: { select: { is_published: true, release_at: true } },
    },
  },
} satisfies Prisma.QuizAttemptSelect;

export type LockedAttempt = Prisma.QuizAttemptGetPayload<{ select: typeof LOCKED_ATTEMPT_SELECT }>;

/**
 * Lock the attempt row, then read it. The lock is the first statement so every
 * field read after it is the committed value no other writer can change until
 * this transaction ends. Null when the attempt does not exist.
 */
export const lockAttempt = async (tx: Tx, attemptId: string): Promise<LockedAttempt | null> => {
  const locked = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM quiz_attempts WHERE id = ${attemptId} FOR UPDATE`;
  if (locked.length === 0) return null;
  return tx.quizAttempt.findUnique({ where: { id: attemptId }, select: LOCKED_ATTEMPT_SELECT });
};

/** How many questions the attempt asks (the count pinned at first admission, else the quiz's). */
export const attemptQuestionCount = (
  attempt: Pick<LockedAttempt, 'agent_config'> & {
    quiz: Pick<LockedAttempt['quiz'], 'question_count'> | null;
  }
) => resolveAttemptQuestionCount(attempt.agent_config, attempt.quiz?.question_count);

/**
 * The hint cost and answer limit the attempt works under (`attemptAnswerRules`):
 * the values its first admission pinned, the old ones (cost 15, no server
 * limit) for an attempt pinned before they existed.
 */
export const attemptRules = (
  attempt: Pick<LockedAttempt, 'agent_config'> & {
    quiz: Pick<LockedAttempt['quiz'], 'hint_cost' | 'max_answers'> | null;
  }
): AnswerRules => attemptAnswerRules(attempt.agent_config, attempt.quiz);

export const findEvent = (tx: Tx, attemptId: string, operationId: string) =>
  tx.quizAttemptEvent.findUnique({
    where: { attempt_id_operation_id: { attempt_id: attemptId, operation_id: operationId } },
  });

/**
 * Append one journal row. Callers hold the attempt row lock, which is what
 * makes `MAX(seq) + 1` safe against the `(attempt_id, seq)` unique index.
 */
export const appendEvent = async (
  tx: Tx,
  attempt: Pick<LockedAttempt, 'id' | 'contract_version' | 'user_id'>,
  event: {
    type: QuizAttemptEventType;
    operationId: string;
    toolCallId?: string | null;
    fence?: string | null;
    inputMessageId?: string | null;
    runId?: string | null;
    payload: Prisma.InputJsonValue;
  }
) => {
  const [{ next }] = await tx.$queryRaw<{ next: number | bigint }[]>`
    SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM quiz_attempt_events WHERE attempt_id = ${attempt.id}`;
  return tx.quizAttemptEvent.create({
    data: {
      attempt_id: attempt.id,
      seq: Number(next),
      type: event.type,
      operation_id: event.operationId,
      tool_call_id: event.toolCallId ?? null,
      turn_fence: event.fence ?? null,
      input_message_id: event.inputMessageId ?? null,
      run_id: event.runId ?? null,
      contract_version: attempt.contract_version,
      payload: event.payload,
      actor_user_id: attempt.user_id,
    },
  });
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** JSON round trip: drops `undefined` so the value is storable as Json. */
export const toJson = <T>(value: T): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

const storedOutput = <T>(event: { payload: Prisma.JsonValue }): T =>
  (isObject(event.payload) ? event.payload.output : undefined) as T;

const describeIssues = (error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): string =>
  error.issues
    .map(issue =>
      issue.path.length ? `${issue.path.map(String).join('.')}: ${issue.message}` : issue.message
    )
    .join('; ');

/** The counts a stored entry carries (`QuestionCounts`), the ones it has. */
const countsOf = (entry: Record<string, unknown>): Partial<QuestionCounts> => {
  const out: Partial<QuestionCounts> = {};
  for (const key of ['answers_given', 'messages_sent', 'hints_used'] as const) {
    const v = entry[key];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) out[key] = v;
  }
  return out;
};

/**
 * Parse the entries this service writes into `question_results_json`. Entries
 * missing a field are dropped. Only questions 1..`questionCount` are returned,
 * in order, one per number.
 */
export const readStoredResults = (json: unknown, questionCount: number): StoredQuestionResult[] => {
  const byNumber = new Map<number, StoredQuestionResult>();
  for (const entry of Array.isArray(json) ? json : []) {
    if (!isObject(entry)) continue;
    const n = entry.question_num;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > questionCount) continue;
    if (
      typeof entry.attempts !== 'number' ||
      typeof entry.eventually_correct !== 'boolean' ||
      typeof entry.credit_earned !== 'number' ||
      typeof entry.emoji !== 'string' ||
      typeof entry.recorded_at !== 'string'
    ) {
      continue;
    }
    byNumber.set(n, {
      question_num: n,
      attempts: entry.attempts,
      tries: typeof entry.tries === 'number' ? entry.tries : entry.attempts,
      eventually_correct: entry.eventually_correct,
      first_attempt_correct:
        typeof entry.first_attempt_correct === 'boolean'
          ? entry.first_attempt_correct
          : entry.attempts === 1 && entry.eventually_correct,
      credit_earned: entry.credit_earned,
      emoji: entry.emoji,
      brief_feedback: typeof entry.brief_feedback === 'string' ? entry.brief_feedback : '',
      ...(entry.revised === true ? { revised: true as const } : {}),
      ...(entry.skipped_by_end === true ? { skipped_by_end: true as const } : {}),
      ...countsOf(entry),
      recorded_at: entry.recorded_at,
    });
  }
  return [...byNumber.values()].sort((a, b) => a.question_num - b.question_num);
};

/** The latest admitted student action (`next` / `try_again`), from the journal. */
const readLastAction = async (tx: Tx | ReturnType<typeof getPrisma>, attemptId: string) => {
  const latest = await tx.quizAttemptEvent.findFirst({
    where: { attempt_id: attemptId, type: 'input_admitted' },
    orderBy: { seq: 'desc' },
    select: { payload: true },
  });
  const action = isObject(latest?.payload) ? latest.payload.action : undefined;
  return action === 'next' || action === 'try_again' ? action : undefined;
};

/** The button (`next` / `try_again`) an admitted student message was, from its journal row. */
const admittedAction = async (tx: Tx, attemptId: string, inputMessageId: string | null) => {
  if (!inputMessageId) return undefined;
  const admitted = await findEvent(tx, attemptId, inputMessageId);
  if (admitted?.type !== 'input_admitted') return undefined;
  const action = isObject(admitted.payload) ? admitted.payload.action : undefined;
  return action === 'next' || action === 'try_again' ? action : undefined;
};

/** Progress of a locked (or freshly read) attempt. */
export const progressOf = async (
  tx: Tx | ReturnType<typeof getPrisma>,
  attempt: Pick<
    LockedAttempt,
    | 'id'
    | 'agent_config'
    | 'quiz'
    | 'questions_asked'
    | 'question_results_json'
    | 'completed_at'
    | 'evaluation_json'
  >
): Promise<AttemptProgress> => {
  const questionCount = attemptQuestionCount(attempt);
  const lastAction = await readLastAction(tx, attempt.id);
  const results = readStoredResults(attempt.question_results_json, questionCount);
  return {
    questionCount,
    presented: attempt.questions_asked ?? 0,
    finalized: results.map(r => r.question_num),
    completed: Boolean(attempt.completed_at),
    hasEvaluation: attempt.evaluation_json !== null && attempt.evaluation_json !== undefined,
    ...(lastAction ? { lastAction } : {}),
  };
};

/**
 * The classroom's own scale, read in the grading transaction (E10). A
 * classroom whose rows were all deleted is given the new-classroom scale
 * first, in the same transaction, so a result's emoji is always one the
 * faculty can see and edit; never an in-code default.
 */
const loadEmojiMappings = (tx: Tx, classroomId: string) => quizScaleForClassroom(classroomId, tx);

// ─── Guards ─────────────────────────────────────────────────────────────────

const requireAttempt = (attempt: LockedAttempt | null): LockedAttempt => {
  if (!attempt)
    throw new QuizGradingError('attempt_not_found', 'This quiz attempt does not exist.');
  if (attempt.agent_runtime !== TRIGGER_CHAT_RUNTIME) {
    throw new QuizGradingError('wrong_runtime', 'This quiz attempt is not served by this runtime.');
  }
  return attempt;
};

const requireOpen = (attempt: LockedAttempt) => {
  if (attempt.completed_at) {
    throw new QuizGradingError(
      'attempt_complete',
      'This quiz attempt is already complete; nothing more can be recorded.'
    );
  }
};

const requireFence = (attempt: LockedAttempt, fence: string) => {
  if (!fence || attempt.turn_fence !== fence) {
    throw new QuizGradingError(
      'stale_turn',
      'This turn is no longer current; a newer turn has taken over the attempt.'
    );
  }
};

/**
 * Run `body` in one locked transaction. A journal row with `f.toolCallId` as
 * its operation id and one of `replayTypes` returns that row's stored output
 * before any other check; the same id under another type is refused.
 */
const inLockedTx = <T>(
  attemptId: string,
  toolCallId: string | undefined,
  replayTypes: QuizAttemptEventType[],
  body: (tx: Tx, attempt: LockedAttempt) => Promise<T>
): Promise<T> =>
  getPrisma().$transaction(async tx => {
    const attempt = requireAttempt(await lockAttempt(tx, attemptId));
    if (toolCallId) {
      const existing = await findEvent(tx, attempt.id, toolCallId);
      if (existing) {
        if (replayTypes.includes(existing.type as QuizAttemptEventType)) {
          return storedOutput<T>(existing);
        }
        throw new QuizGradingError(
          'operation_conflict',
          'This tool call id was already used for a different operation.'
        );
      }
    }
    return body(tx, attempt);
  }, LOCKED_TX_OPTIONS);

// ─── present_question ───────────────────────────────────────────────────────

/** Whether two sandbox specs are the same: template, opening file and every file. */
const sameSandbox = (a: SandboxSpec, b: SandboxSpec | undefined): boolean =>
  b !== undefined &&
  a.template === b.template &&
  a.active_file === b.active_file &&
  Object.keys(a.files).length === Object.keys(b.files).length &&
  Object.entries(a.files).every(
    ([path, code]) => Object.prototype.hasOwnProperty.call(b.files, path) && b.files[path] === code
  );

/**
 * Accept question `n = presented + 1` once question `n - 1` has a result, with
 * `n <= questionCount`; `total_questions` is set to the attempt's count. A
 * re-run of the question already presented (`n = presented`) returns the
 * ORIGINAL stored question and writes nothing; one that carries a sandbox
 * other than the stored card's (or a sandbox where it had none) is refused
 * (`invalid_input`), since the student would see only the stored one.
 *
 * `q` is the card as the tool built it: a code quote is already resolved into
 * `code_snippet` and `source`, which are stored with the rest of the card.
 */
export const presentQuestion = (f: Fenced, q: QuestionCard): Promise<PresentQuestionOutput> =>
  inLockedTx(f.attemptId, f.toolCallId, ['question_presented'], async (tx, attempt) => {
    requireOpen(attempt);
    requireFence(attempt, f.fence);

    const parsed = QuestionCardSchema.safeParse(q);
    if (!parsed.success) {
      throw new QuizGradingError(
        'invalid_input',
        `Invalid question: ${describeIssues(parsed.error)}`
      );
    }
    const question = parsed.data;
    const questionCount = attemptQuestionCount(attempt);
    const presented = attempt.questions_asked ?? 0;
    const n = question.question_number;

    if (n === presented && n >= 1) {
      const original = await tx.quizAttemptEvent.findFirst({
        where: {
          attempt_id: attempt.id,
          type: 'question_presented',
          payload: { path: ['question_number'], equals: n },
        },
        orderBy: { seq: 'desc' },
      });
      if (original) {
        const stored = storedOutput<PresentQuestionOutput>(original);
        // The card shown again is the stored one, sandbox included: a
        // different sandbox would never reach the student, so the model is
        // told rather than handed the old card as if it had taken the new.
        if (question.sandbox && !sameSandbox(question.sandbox, stored?.card?.sandbox)) {
          throw new QuizGradingError(
            'invalid_input',
            `Question ${n} is already out${stored?.card?.sandbox ? ' with its sandbox' : ' without a sandbox'}, and showing it again cannot change that. ` +
              `To show it again, call present_question for question ${n} without sandbox.`
          );
        }
        return stored;
      }
    }

    if (presented >= questionCount) {
      throw new QuizGradingError(
        'out_of_order',
        `All ${questionCount} questions have been presented. Record the last result once the student moves on from it, then submit the evaluation.`
      );
    }
    if (n !== presented + 1) {
      throw new QuizGradingError(
        'out_of_order',
        `question_number must be ${presented + 1}: the next question to present is question ${presented + 1} of ${questionCount}.`
      );
    }
    const finalized = new Set(
      readStoredResults(attempt.question_results_json, questionCount).map(r => r.question_num)
    );
    if (n > 1 && !finalized.has(n - 1)) {
      throw new QuizGradingError(
        'out_of_order',
        `Record the result for question ${n - 1} with record_question_result before presenting question ${n}.`
      );
    }

    const card: QuestionCard = { ...question, question_number: n, total_questions: questionCount };
    const output: PresentQuestionOutput = {
      card,
      question_number: n,
      total_questions: questionCount,
    };
    await appendEvent(tx, attempt, {
      type: 'question_presented',
      operationId: f.toolCallId,
      toolCallId: f.toolCallId,
      fence: f.fence,
      inputMessageId: f.inputMessageId,
      runId: f.runId,
      payload: toJson({ question_number: n, output }),
    });
    await tx.quizAttempt.update({
      where: { id: attempt.id },
      data: { questions_asked: n, last_activity: new Date() },
    });
    return output;
  });

// ─── offer_next_step ────────────────────────────────────────────────────────

/** What the server counted for one offer_next_step call (its output, less the lead-in). */
export type OfferedAnswer = {
  /** This offer is answer `answers_used` to the open question (1 = its first). */
  answers_used: number;
  /** The attempt's answer limit; null when it has none (pinned before limits existed). */
  max_answers: number | null;
  /** Points off each answer after a hint: for the hint button only, never the model. */
  hint_cost: number;
  /** The open question is the attempt's last. */
  last_question: boolean;
};

/**
 * Count one offer_next_step call (the feedback on an answer, and the buttons)
 * as an answer to the open question: the last one presented, with no result
 * yet. The task's tool calls this after its own turn checks (no card this
 * turn, not a hint turn, one offer per turn, never Try again alone).
 *
 * The offer is answer k = (the question's `answer_offered` rows) + 1. With a
 * limit pinned (`maxAnswers`):
 * - k at or past the limit, with Try again offered: refused (`answer_limit`),
 *   nothing written: that was the student's last answer, so the model reveals
 *   the answer and offers Next alone;
 * - the question already took its last answer (a message after it, say): only
 *   Next is taken, and nothing is written, as no answer is counted;
 * - otherwise one `answer_offered` row (question, actions, k), replay-safe by
 *   the tool call id like every other write here.
 * With a limit of 1, Try again is never taken. An attempt with no limit
 * (pinned before limits existed) counts every offer and refuses none.
 *
 * Refused too when no question is open (`out_of_order`): an offer answers the
 * question the student is on; and in a turn the student opened with Try
 * again (`invalid_input`): that turn is a hint, never an answer.
 *
 * One answer per admitted student message: a turn run again for the same
 * message (a redelivery after a run that took its offer and saved no reply)
 * gets that offer's count back, and nothing new is written.
 */
export const offerNextStep = (
  f: Fenced,
  o: { actions: readonly NextStepAction[] }
): Promise<OfferedAnswer> =>
  inLockedTx(f.attemptId, f.toolCallId, ['answer_offered'], async (tx, attempt) => {
    requireOpen(attempt);
    requireFence(attempt, f.fence);

    const actions = [...new Set(o.actions)].filter(a =>
      (NEXT_STEP_ACTIONS as readonly string[]).includes(a)
    );
    if (actions.length === 0 || actions.length !== o.actions.length) {
      throw new QuizGradingError(
        'invalid_input',
        'actions must be ["try_again", "next"] or ["next"], with no repeats.'
      );
    }
    const questionCount = attemptQuestionCount(attempt);
    const n = attempt.questions_asked ?? 0;
    const recorded = readStoredResults(attempt.question_results_json, questionCount).some(
      r => r.question_num === n
    );
    if (n < 1 || recorded) {
      throw new QuizGradingError(
        'out_of_order',
        n < 1
          ? 'No question has been presented yet: present question 1 first.'
          : `Question ${n} already has its result: the student moved on. Present the next question, or submit the evaluation after the last one.`
      );
    }

    // A hint turn ends with a question, never an offer (the task refuses it
    // first; this holds it for any caller): a hint is not an answer.
    if ((await admittedAction(tx, attempt.id, f.inputMessageId)) === 'try_again') {
      throw new QuizGradingError(
        'invalid_input',
        'This is a hint turn: write the hint as your reply text, with no offer_next_step.'
      );
    }

    const rules = attemptRules(attempt);
    const max = rules.maxAnswers;
    const rows = await answerOffers(tx, attempt.id, n);
    const given = rows.length;
    const lastQuestion = n >= questionCount;
    const result = (answersUsed: number): OfferedAnswer => ({
      answers_used: answersUsed,
      max_answers: max,
      hint_cost: rules.hintCost,
      last_question: lastQuestion,
    });

    // The question took its last answer already: what follows is no answer.
    if (max !== null && given >= max) {
      if (actions.includes('try_again')) {
        throw new QuizGradingError(
          'answer_limit',
          `The student has used all ${max} of their answers for question ${n}. ` +
            'Call offer_next_step with actions ["next"] only.'
        );
      }
      return result(given);
    }

    // One answer per student message: a re-run of a turn (the message
    // redelivered after a run that took its offer but saved no reply) is
    // the same answer, not another one. Its count stands; nothing is written.
    const earlier = f.inputMessageId
      ? rows.find(r => r.input_message_id === f.inputMessageId)
      : undefined;
    if (earlier) {
      const answer = isObject(earlier.payload) ? earlier.payload.answer : undefined;
      const k = typeof answer === 'number' ? answer : given;
      if (max !== null && k >= max && actions.includes('try_again')) {
        throw new QuizGradingError(
          'answer_limit',
          `That was the student's last answer for question ${n} (${max} of ${max}). ` +
            'Do not offer Try again: explain the answer now (the reveal) in feedback, and call ' +
            'offer_next_step with actions ["next"] only.'
        );
      }
      return result(k);
    }

    const k = given + 1;
    if (max !== null && k >= max && actions.includes('try_again')) {
      throw new QuizGradingError(
        'answer_limit',
        `That was the student's last answer for question ${n} (${max} of ${max}). ` +
          'Do not offer Try again: explain the answer now (the reveal) in feedback, and call ' +
          'offer_next_step with actions ["next"] only.'
      );
    }

    const output = result(k);
    await appendEvent(tx, attempt, {
      type: 'answer_offered',
      operationId: f.toolCallId,
      toolCallId: f.toolCallId,
      fence: f.fence,
      inputMessageId: f.inputMessageId,
      runId: f.runId,
      payload: toJson({ question_num: n, actions, answer: k, output }),
    });
    await tx.quizAttempt.update({
      where: { id: attempt.id },
      data: { last_activity: new Date() },
    });
    return output;
  });

// ─── record_question_result ─────────────────────────────────────────────────

const sameAnswers = (a: unknown, b: Answer[]) =>
  Array.isArray(a) &&
  a.length === b.length &&
  a.every((x, i) => isObject(x) && x.level === b[i].level && x.hints_before === b[i].hints_before);

/**
 * The answers with each `hints_before` raised, where it is lower, to the Try
 * again clicks admitted before that answer whose reply showed the student a
 * hint (`hintsShown`). The model counts the hints; the server knows the
 * clicks, and a typed hint request can only add to them.
 *
 * Question n's messages are the ones admitted after its card went out and
 * before question n+1's card. A typed message (no button) can carry an
 * answer; answers are taken one per typed message, in order, so the k-th
 * answer came no earlier than the k-th typed message and the clicks before
 * that message are its floor. An answer past the last typed message takes the
 * last message's floor, so a click after the final answer (a hint, then Next)
 * counts for none of them. Floors never decrease, so the answers keep
 * `hints_before` non-decreasing.
 */
const floorHintsAtTryAgain = async (
  tx: Tx,
  attempt: Pick<LockedAttempt, 'id' | 'conversation_id'>,
  questionNum: number,
  answers: Answer[]
): Promise<Answer[]> => {
  if (answers.length === 0) return answers;
  const walk = await questionInputs(tx, attempt, questionNum);
  if (!walk) return answers;
  let clicks = 0;
  const floors: number[] = [];
  for (const input of walk.inputs) {
    if (input.action === 'try_again') {
      if (input.id && walk.shown.has(input.id)) clicks += 1;
    } else if (input.typed) floors.push(clicks);
  }
  if (floors.length === 0) return answers;
  return answers.map((a, k) => {
    const floor = floors[Math.min(k, floors.length - 1)];
    return a.hints_before >= floor ? a : { ...a, hints_before: floor };
  });
};

/** One admitted input of a question, as `questionInputs` reads it from the journal. */
type QuestionInput = {
  /** The student message id (null for the begin action). */
  id: string | null;
  action?: 'next' | 'try_again';
  /** A message the student typed or submitted (no button): it may carry an answer. */
  typed: boolean;
};

/**
 * Question n's admitted inputs, oldest first: the `input_admitted` journal
 * rows after its card went out and before question n+1's card, and the Try
 * again clicks among them whose reply showed a hint (`hintsShown`). Null
 * when question n was never presented. The one walk behind
 * `floorHintsAtTryAgain` and `questionCounts`, so a click counts the same in
 * both.
 */
const questionInputs = async (
  tx: Tx,
  attempt: Pick<LockedAttempt, 'id' | 'conversation_id'>,
  questionNum: number
): Promise<{ inputs: QuestionInput[]; shown: Set<string> } | null> => {
  const cards = await tx.quizAttemptEvent.findMany({
    where: { attempt_id: attempt.id, type: 'question_presented' },
    select: { seq: true, payload: true },
  });
  const cardSeq = (n: number) =>
    cards.find(c => isObject(c.payload) && c.payload.question_number === n)?.seq;
  const from = cardSeq(questionNum);
  if (from === undefined) return null;
  const to = cardSeq(questionNum + 1);
  const rows = await tx.quizAttemptEvent.findMany({
    where: {
      attempt_id: attempt.id,
      type: 'input_admitted',
      seq: { gt: from, ...(to !== undefined ? { lt: to } : {}) },
    },
    orderBy: { seq: 'asc' },
    select: { payload: true, input_message_id: true },
  });
  const inputs = rows.map(({ payload, input_message_id }): QuestionInput => {
    const p = isObject(payload) ? payload : {};
    const action = p.action === 'next' || p.action === 'try_again' ? p.action : undefined;
    return {
      id: input_message_id,
      ...(action ? { action } : {}),
      typed: p.kind === 'message' && p.action === undefined,
    };
  });
  const clickIds = inputs.flatMap(i => (i.action === 'try_again' && i.id ? [i.id] : []));
  const shown = await hintsShown(tx, attempt.conversation_id, clickIds);
  return { inputs, shown };
};

/** What the server counts for a question when it is recorded (staff only, never graded). */
export type QuestionCounts = {
  /** offer_next_step calls the server took for it (`answer_offered`). */
  answers_given: number;
  /** Messages the student typed or submitted while it was open (no button clicks). */
  messages_sent: number;
  /** Try again clicks whose reply showed a hint (`floorHintsAtTryAgain`'s rule). */
  hints_used: number;
};

/** The `answer_offered` rows of question n, oldest first. */
const answerOffers = (tx: Tx, attemptId: string, questionNum: number) =>
  tx.quizAttemptEvent.findMany({
    where: {
      attempt_id: attemptId,
      type: 'answer_offered',
      payload: { path: ['question_num'], equals: questionNum },
    },
    orderBy: { seq: 'asc' },
    select: { id: true, input_message_id: true, payload: true },
  });

/** Question n's counts (all 0 for a question never presented). */
const questionCounts = async (
  tx: Tx,
  attempt: Pick<LockedAttempt, 'id' | 'conversation_id'>,
  questionNum: number
): Promise<QuestionCounts> => {
  const walk = await questionInputs(tx, attempt, questionNum);
  if (!walk) return { answers_given: 0, messages_sent: 0, hints_used: 0 };
  return {
    answers_given: (await answerOffers(tx, attempt.id, questionNum)).length,
    messages_sent: walk.inputs.filter(i => i.typed).length,
    hints_used: walk.inputs.filter(i => i.action === 'try_again' && i.id && walk.shown.has(i.id))
      .length,
  };
};

/**
 * The Try again clicks (student message ids) whose reply showed the student a
 * hint. A click's reply is the first assistant row after the click's own row,
 * before the next user row, finished or partial; it showed a hint when its
 * parts pass `replyShowsHint`: text that is not blank, and no notice. So a
 * reply the student stopped part way counts once it has text (the text
 * reached them, and the transcript keeps it: `loadCanonicalMessages`), while
 * a reply that failed or ran out of time (it carries a notice), one that
 * shows only a notice or no text, and a reply never saved count for nothing.
 * The chat gives Try again back after exactly the replies this leaves out
 * (`buttonSetsOf` in QuizChat applies the same predicate).
 */
const hintsShown = async (
  tx: Tx,
  conversationId: string | null,
  clickIds: readonly string[]
): Promise<Set<string>> => {
  if (!conversationId || clickIds.length === 0) return new Set();
  const rows = await tx.aIConversationMessage.findMany({
    where: { conversation_id: conversationId },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    select: { id: true, ui_message_id: true, role: true },
  });
  const replyOf = new Map<string, string>();
  for (const clickId of clickIds) {
    const at = rows.findIndex(r => r.role === 'USER' && r.ui_message_id === clickId);
    if (at === -1) continue;
    const reply = rows.slice(at + 1).find(r => r.role === 'USER' || r.role === 'ASSISTANT');
    if (reply?.role === 'ASSISTANT') replyOf.set(clickId, reply.id);
  }
  if (replyOf.size === 0) return new Set();
  // Only the replies' parts: a long conversation's rows are not read whole.
  const replies = await tx.aIConversationMessage.findMany({
    where: { id: { in: [...new Set(replyOf.values())] } },
    select: { id: true, parts: true },
  });
  const showsHint = new Set(
    replies.filter(r => replyShowsHint(Array.isArray(r.parts) ? r.parts : [])).map(r => r.id)
  );
  return new Set([...replyOf].flatMap(([clickId, id]) => (showsHint.has(id) ? [clickId] : [])));
};

/**
 * Write `entries` into the attempt's `question_results_json` in one update,
 * each in place of any stored entry for its question, in question order, and
 * stamp `last_activity`, unless `touchActivity` is false (the expired close,
 * which is no activity on the attempt). Returns the array written.
 */
const writeProjection = async (
  tx: Tx,
  attempt: LockedAttempt,
  questionCount: number,
  entries: StoredQuestionResult[],
  touchActivity = true
): Promise<Prisma.InputJsonArray> => {
  const numbers = new Set(entries.map(e => e.question_num));
  const others = (
    Array.isArray(attempt.question_results_json) ? attempt.question_results_json : []
  ).filter(
    e => !(isObject(e) && typeof e.question_num === 'number' && numbers.has(e.question_num))
  );
  const numberOf = (e: unknown) =>
    isObject(e) && typeof e.question_num === 'number' ? e.question_num : questionCount + 1;
  const next = [...others, ...entries.map(toJson)].sort(
    (x, y) => numberOf(x) - numberOf(y)
  ) as Prisma.InputJsonArray;
  await tx.quizAttempt.update({
    where: { id: attempt.id },
    data: {
      question_results_json: next,
      ...(touchActivity ? { last_activity: new Date() } : {}),
    },
  });
  return next;
};

/**
 * Finalize a presented question from the answers the model rated. The server
 * scores it (`deriveResult`) and picks the emoji from the classroom mapping.
 * Each answer's hint count is first raised to the Try again clicks admitted
 * before it whose reply showed a hint (`floorHintsAtTryAgain`); the journal
 * keeps what the model sent as `reported_answers` when that changed anything.
 * The credit uses the attempt's pinned hint cost (`attemptRules`). The entry
 * and its journal row also carry the question's counts (`questionCounts`:
 * answers the server took, typed messages, hints shown), for staff; when the
 * model's answer list is longer or shorter than the answers taken, the row
 * keeps the model's count too (`reported_answer_count`).
 *
 * - First record → `result_finalized`.
 * - The same answers again, in any turn (a retried call) → the stored result.
 * - Different answers in the run of the turn that wrote the result (same
 *   input message and turn fence) → refused (`already_recorded`): the stored
 *   result stands, and the model is told so rather than handed it back as if
 *   its own call had been kept.
 * - Different answers in a re-run of that turn (a redelivered message: same
 *   input message, new fence) → the stored result; the earlier run's stands.
 * - Different answers in a later turn → refused (`revision_refused`): the
 *   result is final (`RESULT_REVISIONS_ALLOWED`).
 */
export const finalizeQuestion = (
  f: Fenced,
  r: RecordQuestionResult
): Promise<QuestionResultOutput> =>
  inLockedTx(
    f.attemptId,
    f.toolCallId,
    ['result_finalized', 'result_revised'],
    async (tx, attempt) => {
      requireOpen(attempt);
      requireFence(attempt, f.fence);

      const parsed = RecordQuestionResultSchema.safeParse(r);
      if (!parsed.success) {
        throw new QuizGradingError(
          'invalid_input',
          `Invalid question result: ${describeIssues(parsed.error)}`
        );
      }
      const { question_num, brief_feedback } = parsed.data;
      const questionCount = attemptQuestionCount(attempt);
      const presented = attempt.questions_asked ?? 0;

      if (question_num > questionCount) {
        throw new QuizGradingError(
          'invalid_input',
          `question_num must be from 1 to ${questionCount} for this quiz (received ${question_num}).`
        );
      }
      if (question_num > presented) {
        throw new QuizGradingError(
          'out_of_order',
          `Question ${question_num} has not been presented yet (the latest presented is ${presented}). ` +
            'Present it with present_question and record its result after the student has answered it.'
        );
      }

      // Floored before any comparison, so a re-sent call with the same
      // counts matches the result stored from it. Then cut to the attempt's
      // answer limit: an answer after the last allowed one (typed after the
      // reveal) never scores. The model's full list stays in the journal.
      const floorAnswers = await floorHintsAtTryAgain(
        tx,
        attempt,
        question_num,
        parsed.data.answers
      );
      const { maxAnswers } = attemptRules(attempt);
      const answers =
        maxAnswers !== null && floorAnswers.length > maxAnswers
          ? floorAnswers.slice(0, maxAnswers)
          : floorAnswers;
      const floored = !sameAnswers(parsed.data.answers, answers);

      const history = await tx.quizAttemptEvent.findMany({
        where: {
          attempt_id: attempt.id,
          type: { in: ['result_finalized', 'result_revised'] },
          payload: { path: ['question_num'], equals: question_num },
        },
        orderBy: { seq: 'asc' },
      });
      const latest = history.at(-1);

      if (latest) {
        const latestPayload = isObject(latest.payload) ? latest.payload : {};
        if (sameAnswers(latestPayload.answers, answers)) {
          return storedOutput<QuestionResultOutput>(latest);
        }
        const sameTurn = (latest.input_message_id ?? null) === (f.inputMessageId ?? null);
        if (sameTurn) {
          if ((latest.turn_fence ?? null) === f.fence) {
            throw new QuizGradingError(
              'already_recorded',
              `Question ${question_num} already has a result from this turn, and it stands. ` +
                'Do not record it again in this turn.'
            );
          }
          return storedOutput<QuestionResultOutput>(latest);
        }
        // A recorded result is final. With RESULT_REVISIONS_ALLOWED, a change
        // would follow something the student said about the question (never
        // the Next click alone), once.
        if (
          !RESULT_REVISIONS_ALLOWED ||
          (await admittedAction(tx, attempt.id, f.inputMessageId)) === 'next' ||
          history.some(e => e.type === 'result_revised')
        ) {
          throw new QuizGradingError(
            'revision_refused',
            `That question's result is final: question ${question_num} is already recorded and ` +
              'cannot change. Do not record it again.'
          );
        }
      }

      // Scored with the attempt's pinned hint cost (15 for one pinned before
      // quizzes set their own).
      const derived = deriveResult(answers, attemptRules(attempt).hintCost);
      const emoji = gradeToEmoji(
        derived.credit_earned,
        await loadEmojiMappings(tx, attempt.quiz.classroom_id)
      );
      // What the server counted while the question was open: staff see it,
      // grading never reads it.
      const counts = await questionCounts(tx, attempt, question_num);
      const revised = Boolean(latest);
      const entry: StoredQuestionResult = {
        question_num,
        attempts: derived.tries,
        tries: derived.tries,
        eventually_correct: derived.eventually_correct,
        first_attempt_correct: derived.first_attempt_correct,
        credit_earned: derived.credit_earned,
        emoji,
        brief_feedback,
        ...(revised ? { revised: true as const } : {}),
        ...counts,
        recorded_at: new Date().toISOString(),
      };
      const output: QuestionResultOutput = {
        question_num,
        emoji,
        brief_feedback,
        ...(revised ? { revised: true as const } : {}),
      };

      await writeProjection(tx, attempt, questionCount, [entry]);
      const previous = latest && isObject(latest.payload) ? latest.payload : null;
      await appendEvent(tx, attempt, {
        type: revised ? 'result_revised' : 'result_finalized',
        operationId: f.toolCallId,
        toolCallId: f.toolCallId,
        fence: f.fence,
        inputMessageId: f.inputMessageId,
        runId: f.runId,
        payload: toJson({
          question_num,
          answers,
          ...(floored ? { reported_answers: parsed.data.answers } : {}),
          ...derived,
          ...counts,
          // The model's own answer count, when it differs from the offers the
          // server took: both stand in the journal; the model's list, cut to
          // the answer limit, scores.
          ...(parsed.data.answers.length !== counts.answers_given
            ? { reported_answer_count: parsed.data.answers.length }
            : {}),
          emoji,
          brief_feedback,
          ...(previous
            ? {
                previous: {
                  answers: previous.answers,
                  credit_earned: previous.credit_earned,
                  emoji: previous.emoji,
                  brief_feedback: previous.brief_feedback,
                },
              }
            : {}),
          output,
        }),
      });
      return output;
    }
  );

// ─── submit_quiz_evaluation / server completion ─────────────────────────────

type CompletionInput =
  | { source: 'model'; feedback: QuizEvaluationFeedback }
  /**
   * `endedBy: 'turn_limit'`: the server ends the attempt at the per-attempt
   * message limit (quizChat.service), every question without a result
   * counted as skipped, the open one included. `endedBy: 'expired'`: the same,
   * for an attempt past its session deadline (`closeExpiredAttempt`), with
   * `completedAt` the student's last activity rather than the moment the close
   * ran, and `last_activity` left as it is: the close is not the student's.
   */
  | { source: 'server'; endedBy?: 'turn_limit' | 'expired'; completedAt?: Date };

const readEvaluation = (json: Prisma.JsonValue): QuizEvaluationRecordV2 =>
  QuizEvaluationRecordV2Schema.parse(json);

/**
 * Complete the attempt once questions 1..questionCount all have results:
 * `evaluation_json`, both percentages, `completed_at` and `session_status` in
 * one update, with an `evaluation_completed` journal row. The scores come from
 * the stored results, never from the model. An attempt already completed
 * returns its stored evaluation.
 *
 * The model's `ended_early: true` (the student confirmed ending the quiz
 * early) first records every question without a result as skipped
 * (`fillSkippedByEnd`), in the same transaction, so the score is over every
 * question. It is refused in a turn with no student message of its own (a
 * button click, or the begin action): the confirmation is that message. It is
 * also refused (`open_question_unrecorded`) while the latest presented
 * question has no result, unless its card went out in this same turn: the
 * student may have answered it, so the model records it first rather than
 * the server scoring it 0. Only questions after it (and a card of this turn)
 * are filled.
 *
 * The evaluation band (`evaluation`, `numeric_score`) is the server's, from
 * the partial credit (`gradeBandFor`): on the record for either source, and in
 * the model's feedback in place of what the model sent. The model's
 * `final_acknowledgment` is kept in the feedback.
 *
 * `source: 'server'` (Q17) records no feedback text, so no acknowledgment;
 * `toolCallId` is then optional and the journal row uses a fixed operation id.
 * With `endedBy: 'turn_limit'` (`completeAtTurnLimit`) or `'expired'`
 * (`closeExpiredAttempt`) it fills every question without a result as
 * skipped, the open one included, with no student confirmation: the server
 * ends the attempt, not the student.
 */
export const completeWithEvaluation = async (
  f: Omit<Fenced, 'toolCallId'> & { toolCallId?: string },
  o: CompletionInput
): Promise<QuizEvaluationRecordV2> => {
  const record = await inLockedTx(
    f.attemptId,
    f.toolCallId,
    ['evaluation_completed'],
    (tx, attempt) => completeLocked(tx, attempt, f, o)
  );
  await queueAttemptSync(f.attemptId);
  return record;
};

/**
 * `completeWithEvaluation`'s body, for a caller that already holds the attempt
 * row lock in `tx`.
 */
export const completeLocked = async (
  tx: Tx,
  attempt: LockedAttempt,
  f: CompletionCall,
  o: CompletionInput
): Promise<QuizEvaluationRecordV2> => {
  if (attempt.completed_at) {
    if (attempt.evaluation_json !== null && attempt.evaluation_json !== undefined) {
      return readEvaluation(attempt.evaluation_json);
    }
    requireOpen(attempt);
  }
  requireFence(attempt, f.fence);

  const questionCount = attemptQuestionCount(attempt);
  let stored: unknown = attempt.question_results_json;
  const recorded = new Set(readStoredResults(stored, questionCount).map(r => r.question_num));
  const missing = Array.from({ length: questionCount }, (_, i) => i + 1).filter(
    n => !recorded.has(n)
  );
  const endedEarly = o.source === 'model' && o.feedback.ended_early === true;
  const endedBy = o.source === 'server' ? o.endedBy : undefined;
  let skippedByEnd: number[] = [];
  if (missing.length > 0 && endedBy) {
    stored = await fillSkippedByEnd(tx, attempt, f, questionCount, missing, endedBy !== 'expired');
    skippedByEnd = missing;
  } else if (missing.length > 0) {
    if (!endedEarly) {
      throw new QuizGradingError(
        'incomplete',
        `${missing.length > 1 ? 'Questions' : 'Question'} ${missing.join(', ')} ` +
          `${missing.length > 1 ? 'have' : 'has'} no result. Record each one you presented once the ` +
          'student has moved on from it; present any not yet presented. Then submit again. ' +
          '(If the student confirmed ending early, submit with ended_early instead.)'
      );
    }
    // The student's own message confirms an early end: never a button click.
    const action = await admittedAction(tx, attempt.id, f.inputMessageId);
    if (!f.inputMessageId || action) {
      throw new QuizGradingError(
        'end_not_confirmed',
        "An early end needs the student's own message confirming it, and " +
          (action
            ? 'this turn began with a button click. '
            : 'this turn has no student message. ') +
          'Leave ended_early out and carry on with the quiz.'
      );
    }
    // A presented question with no result may have been answered: the model
    // records it (answers [] if the student gave none) rather than the server
    // scoring it 0 for good. A card that went out in this same turn has no
    // answer yet, so it is filled like the unpresented ones.
    const presented = attempt.questions_asked ?? 0;
    const presentedThisTurn =
      presented >= 1 &&
      missing.includes(presented) &&
      (await tx.quizAttemptEvent.findFirst({
        where: {
          attempt_id: attempt.id,
          type: 'question_presented',
          input_message_id: f.inputMessageId,
          payload: { path: ['question_number'], equals: presented },
        },
        select: { id: true },
      })) !== null;
    const unrecorded = missing.filter(
      n => n <= presented && !(n === presented && presentedThisTurn)
    );
    if (unrecorded.length > 0) {
      throw new QuizGradingError(
        'open_question_unrecorded',
        `Record question ${unrecorded[0]} first (answers [] if the student gave none; student_asked_to_move_on: true), ` +
          'then submit again with ended_early.'
      );
    }
    stored = await fillSkippedByEnd(tx, attempt, f, questionCount, missing);
    skippedByEnd = missing;
  }
  const results = readStoredResults(stored, questionCount);

  const percentages = computeAttemptPercentages(results);
  // The band follows the score, for either source: the model's own choice of
  // evaluation and numeric_score is replaced.
  const band = gradeBandFor(percentages.partial_credit_percentage);

  let feedback: Omit<QuizEvaluationFeedback, 'quiz_complete' | 'ended_early'> | undefined;
  if (o.source === 'model') {
    const parsed = QuizEvaluationFeedbackSchema.safeParse(o.feedback);
    if (!parsed.success) {
      throw new QuizGradingError(
        'invalid_input',
        `Invalid evaluation: ${describeIssues(parsed.error)}`
      );
    }
    const { quiz_complete: _complete, ended_early: _endedEarly, ...rest } = parsed.data;
    feedback = { ...rest, ...band };
  }

  const record: QuizEvaluationRecordV2 = QuizEvaluationRecordV2Schema.parse({
    v: 2,
    source: o.source,
    ...(feedback ? { feedback } : {}),
    ...band,
    ...percentages,
    question_results: results.map(({ recorded_at: _at, ...rest }) => rest),
  });

  // Completed now, unless the server names the instant (an expired attempt
  // ends at the student's last activity, whenever the close runs: the late
  // penalty reads it). The expired close is no activity of the student's, so
  // it leaves `last_activity` as it was.
  const completedAt = (o.source === 'server' && o.completedAt) || new Date();
  await tx.quizAttempt.update({
    where: { id: attempt.id },
    data: {
      evaluation_json: toJson(record),
      partial_credit_percentage: percentages.partial_credit_percentage,
      first_attempt_percentage: percentages.first_attempt_percentage,
      completed_at: completedAt,
      session_status: 'completed',
      ...(endedBy === 'expired' ? {} : { last_activity: completedAt }),
    },
  });
  const operationId = f.toolCallId ?? SERVER_COMPLETION_OPERATION_ID;
  await appendEvent(tx, attempt, {
    type: 'evaluation_completed',
    operationId,
    toolCallId: f.toolCallId ?? null,
    fence: f.fence,
    inputMessageId: f.inputMessageId,
    runId: f.runId,
    payload: toJson({
      source: o.source,
      ...(endedBy ? { ended_by: endedBy } : {}),
      ...(skippedByEnd.length > 0 ? { ended_early: true, skipped_by_end: skippedByEnd } : {}),
      output: record,
    }),
  });
  return record;
};

/**
 * Complete the attempt at the per-attempt message limit, for quizChat.service
 * (at the end of the turn that answered the last admitted message, and in
 * admission for a message after it), which holds the row lock in `tx`: a
 * fresh turn fence first, so no earlier turn can write after it, then
 * `completeLocked` with `endedBy: 'turn_limit'`. `inputMessageId` is the last
 * admitted message whose turn ended the attempt, for its journal rows; null
 * from admission. Returns the evaluation record.
 */
export const completeAtTurnLimit = async (
  tx: Tx,
  attempt: LockedAttempt,
  runId: string,
  inputMessageId: string | null = null
): Promise<QuizEvaluationRecordV2> => {
  const fence = newFence();
  await tx.quizAttempt.update({ where: { id: attempt.id }, data: { turn_fence: fence } });
  attempt.turn_fence = fence;
  return completeLocked(
    tx,
    attempt,
    { attemptId: attempt.id, fence, inputMessageId, runId },
    { source: 'server', endedBy: 'turn_limit' }
  );
};

/** Where an expired attempt was met and closed: the audit row's `data.surface`. */
export type ExpiredCloseSurface =
  | 'create_new'
  | 'session'
  | 'own_attempt_view'
  | 'staff_attempt_view'
  | 'preview_attempt_view';

/** Who met the expired attempt: the signed-in caller, from their session and membership. */
export type ExpiredCloseActor = {
  userId: string;
  role: Role;
  surface: ExpiredCloseSurface;
  /** The platform admin viewing as the caller ("View as"), for the audit row. */
  impersonatedBy?: string | null;
};

/**
 * Whether a chat attempt is past its session deadline and still open: the
 * turn admission's rule (quizChat.service `revalidate`). No deadline stamped
 * (every `ai_agent` attempt): never expired.
 */
export const isExpiredOpenAttempt = (
  attempt: {
    agent_runtime?: string | null;
    completed_at?: Date | string | null;
    session_expires_at?: Date | string | null;
  },
  now: Date = new Date()
): boolean => {
  if (attempt.agent_runtime !== TRIGGER_CHAT_RUNTIME || attempt.completed_at) return false;
  if (!attempt.session_expires_at) return false;
  const deadline = new Date(attempt.session_expires_at).getTime();
  return Number.isFinite(deadline) && deadline <= now.getTime();
};

/**
 * Close a chat attempt past its session deadline (Q19: it takes no more
 * turns, and nothing else would ever complete it), where it is met: a new
 * attempt (`quizAttempt.createNew`), the session route, the attempt drawers.
 * The same completion as the message limit (`completeAtTurnLimit`): a fresh
 * fence first, so no earlier turn can write after it, then `completeLocked`
 * with `endedBy: 'expired'`: the results recorded so far, every other
 * question skipped, the open one included.
 *
 * `completed_at` is the student's last activity, not the deadline nor the
 * moment the close runs: when their last turn was admitted (the latest
 * `input_admitted` journal row: a message, a code submission, a button click
 * or the begin action), else when the attempt started. `last_activity` is no
 * measure of it (the model's tool calls and a redelivered turn move it too)
 * and the close leaves it as it was. So the late penalty (@classmoji/utils
 * `lateHours`) counts only activity after the due date, never the 30 days the
 * session stood open.
 *
 * Everything is read from the locked row, never from the caller: an attempt
 * that is gone, on another runtime, complete or not yet expired is left as it
 * is (null). So is one whose classroom is not ACTIVE, whoever meets it, the
 * owner included: closing writes a grade, and a LOCKED or UNPUBLISHED
 * classroom is read-only to its grades; it closes once the classroom is
 * ACTIVE again. Racing closes serialize on the row lock; the loser finds it
 * complete and writes nothing. The winner writes one audit row in the same
 * transaction (`data.tool: 'quiz_chat.expired_close'`), naming `actor`, the
 * signed-in caller whose request met it (the attempt's owner, or staff
 * reading it), and the attempt's owner. Returns the evaluation record.
 */
export const closeExpiredAttempt = async (
  attemptId: string,
  actor: ExpiredCloseActor
): Promise<QuizEvaluationRecordV2 | null> => {
  const closed = await getPrisma().$transaction(
    async (tx): Promise<QuizEvaluationRecordV2 | null> => {
      const attempt = await lockAttempt(tx, attemptId);
      if (!attempt || !isExpiredOpenAttempt(attempt)) return null;
      if (attempt.quiz.classroom.status !== 'ACTIVE') return null;

      const lastAdmitted = await tx.quizAttemptEvent.findFirst({
        where: { attempt_id: attempt.id, type: 'input_admitted' },
        orderBy: { seq: 'desc' },
        select: { created_at: true },
      });
      const lastActiveAt = lastAdmitted?.created_at ?? attempt.started_at;

      const fence = newFence();
      await tx.quizAttempt.update({ where: { id: attempt.id }, data: { turn_fence: fence } });
      attempt.turn_fence = fence;
      const record = await completeLocked(
        tx,
        attempt,
        { attemptId: attempt.id, fence, inputMessageId: null, runId: null },
        { source: 'server', endedBy: 'expired', completedAt: lastActiveAt }
      );
      await tx.auditLog.create({
        data: {
          user_id: actor.userId,
          classroom_id: attempt.quiz.classroom_id,
          role: actor.role,
          action: 'UPDATE',
          resource_type: 'QUIZ_ATTEMPT' satisfies AuditResourceType,
          resource_id: attempt.id,
          data: toJson({
            tool: 'quiz_chat.expired_close',
            surface: actor.surface,
            quiz_id: attempt.quiz_id,
            owner_user_id: attempt.user_id,
            session_expires_at: attempt.session_expires_at!.toISOString(),
            completed_at: lastActiveAt.toISOString(),
            partial_credit_percentage: record.partial_credit_percentage,
            skipped_by_end: record.question_results
              .filter(r => r.skipped_by_end === true)
              .map(r => r.question_num),
            ...(actor.impersonatedBy ? { impersonated_by: actor.impersonatedBy } : {}),
          }),
        },
      });
      return record;
    },
    LOCKED_TX_OPTIONS
  );
  if (closed) await queueAttemptSync(attemptId);
  return closed;
};

/**
 * Record each of `missing` as skipped because the quiz ended early (the
 * student confirmed it, or the server ended it at the message limit or its
 * session deadline): the
 * result of a skip (`deriveResult([])`, the classroom's emoji for it), no
 * feedback line, and `skipped_by_end` on the entry and its
 * `result_finalized` journal row. The caller holds the row lock and completes
 * in the same transaction. `touchActivity` false (the expired close) leaves
 * `last_activity` as it was. Returns the results array written.
 */
const fillSkippedByEnd = async (
  tx: Tx,
  attempt: LockedAttempt,
  f: CompletionCall,
  questionCount: number,
  missing: number[],
  touchActivity = true
): Promise<Prisma.InputJsonArray> => {
  const derived = deriveResult([]);
  const emoji = gradeToEmoji(
    derived.credit_earned,
    await loadEmojiMappings(tx, attempt.quiz.classroom_id)
  );
  const recordedAt = new Date().toISOString();
  const operation = f.toolCallId ?? SERVER_COMPLETION_OPERATION_ID;
  const entries: StoredQuestionResult[] = [];
  for (const n of missing) {
    const output: QuestionResultOutput = { question_num: n, emoji, brief_feedback: '' };
    // The open question may have been answered before the end; the others
    // were never presented and count nothing.
    const counts = await questionCounts(tx, attempt, n);
    entries.push({
      question_num: n,
      attempts: derived.tries,
      tries: derived.tries,
      eventually_correct: derived.eventually_correct,
      first_attempt_correct: derived.first_attempt_correct,
      credit_earned: derived.credit_earned,
      emoji,
      brief_feedback: '',
      skipped_by_end: true,
      ...counts,
      recorded_at: recordedAt,
    });
    await appendEvent(tx, attempt, {
      type: 'result_finalized',
      operationId: `${operation}:skipped_by_end:${n}`,
      toolCallId: f.toolCallId ?? null,
      fence: f.fence,
      inputMessageId: f.inputMessageId,
      runId: f.runId,
      payload: toJson({
        question_num: n,
        answers: [],
        ...derived,
        emoji,
        brief_feedback: '',
        skipped_by_end: true,
        ...counts,
        output,
      }),
    });
  }
  return writeProjection(tx, attempt, questionCount, entries, touchActivity);
};

// ─── explore_codebase history ───────────────────────────────────────────────

/**
 * Journal one finished exploration (`exploration_completed`): the files read
 * and the excerpts returned to the model, so later turns can build on them. A
 * completed attempt records nothing.
 */
export const recordExploration = (
  f: Fenced,
  e: { filesRead: string[]; excerpts: string }
): Promise<void> =>
  inLockedTx(f.attemptId, f.toolCallId, ['exploration_completed'], async (tx, attempt) => {
    if (attempt.completed_at) return;
    requireFence(attempt, f.fence);
    await appendEvent(tx, attempt, {
      type: 'exploration_completed',
      operationId: f.toolCallId,
      toolCallId: f.toolCallId,
      fence: f.fence,
      inputMessageId: f.inputMessageId,
      runId: f.runId,
      payload: toJson({ files_read: e.filesRead, excerpts: e.excerpts, output: null }),
    });
  }).then(() => undefined);

/** Every recorded exploration, oldest first: files read (unique, in order) and excerpts. */
export const listExplorations = async (
  attemptId: string
): Promise<{ filesRead: string[]; excerpts: string[] }> => {
  const events = await getPrisma().quizAttemptEvent.findMany({
    where: { attempt_id: attemptId, type: 'exploration_completed' },
    orderBy: { seq: 'asc' },
    select: { payload: true },
  });
  const files = new Set<string>();
  const excerpts: string[] = [];
  for (const { payload } of events) {
    if (!isObject(payload)) continue;
    if (Array.isArray(payload.files_read)) {
      for (const path of payload.files_read) if (typeof path === 'string') files.add(path);
    }
    if (typeof payload.excerpts === 'string' && payload.excerpts) excerpts.push(payload.excerpts);
  }
  return { filesRead: [...files], excerpts };
};

// ─── Progress ───────────────────────────────────────────────────────────────

/** `{ questionCount, presented, finalized, score, completed, hasEvaluation, lastAction? }` from Neon. */
export const getProgress = async (attemptId: string): Promise<AttemptProgress> => {
  const attempt = await getPrisma().quizAttempt.findUnique({
    where: { id: attemptId },
    select: LOCKED_ATTEMPT_SELECT,
  });
  if (!attempt)
    throw new QuizGradingError('attempt_not_found', 'This quiz attempt does not exist.');
  return progressOf(getPrisma(), attempt);
};

/** Fresh fence value for an admitted turn. */
export const newFence = () => randomUUID();

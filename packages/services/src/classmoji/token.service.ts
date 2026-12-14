import { reportError } from '@classmoji/utils/error-report';
import getPrisma, { USER_STAFF_VIEW_SELECT } from '@classmoji/database';
import {
  effectiveTokensPerHour,
  openToStudents,
  quizExtensionDescription,
  titleFromQuizExtensionDescription,
  withLogins,
} from '@classmoji/utils';
import { Prisma } from '@classmoji/database/client';
import type { TokenTransactionType } from '@classmoji/database/client';
import { recordForActor, type AuditActor, type ServiceAudit } from './audit.service.ts';
import { quizzesVisibleOrThrow } from './entitlement.service.ts';
import { recordPushAfterExtension } from './gitRepoAssignment.service.ts';
import { queueGradeSync, queueSubmissionSync } from './ltiGradeQueue.ts';

/**
 * One extension row. A row names at most one thing it was bought for: a
 * repository submission (`git_repo_assignment_id`) or a quiz assignment
 * (`assignment_id`); the database refuses both at once.
 */
interface UpdateExtensionInput {
  classroom_id: string;
  student_id: string;
  amount: number;
  /**
   * A TokenTransactionType. Typed wider only because the legacy
   * `request_extension` task (packages/tasks workflows/extension.ts) still
   * passes 'EXTENSION', which the column does not accept.
   */
  type: TokenTransactionType | (string & {});
  hours_purchased?: number | null;
  description?: string | null;
  git_repo_assignment_id?: string | null;
  assignment_id?: string | null;
}

interface AssignToStudentInput {
  classroomId: string;
  studentId: string;
  amount: number;
  type?: TokenTransactionType | string;
  description?: string;
  repositoryAssignmentId?: string | null;
  [key: string]: unknown;
}

/**
 * A student's ledger is ordered by created_at, newest first. The id breaks a
 * tie between rows stored at the same millisecond, so every reader and writer
 * agrees on which row is the latest.
 */
const LATEST_FIRST: Prisma.TokenTransactionOrderByWithRelationInput[] = [
  { created_at: 'desc' },
  { id: 'desc' },
];

export type LedgerTx = Prisma.TransactionClient;

export const LEDGER_TX = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

/**
 * Serialize writes to one student's ledger in one classroom, so each new row
 * is computed from the true latest balance. Every ledger writer calls this
 * inside its transaction before it reads the latest row; the lock is released
 * when the transaction commits or rolls back. Two pairs that hash to the same
 * key only wait on each other, which is harmless.
 *
 * The lock relies on read-committed statement-level snapshots: the read that
 * follows it sees every row committed by the writer that held the lock before.
 * Callers therefore pin `LEDGER_TX` (read committed) explicitly rather than
 * depend on the database default.
 *
 * `$executeRaw` because pg_advisory_xact_lock returns void, which `$queryRaw`
 * cannot deserialize. The values are bound as parameters.
 */
const lockLedger = async (tx: LedgerTx, classroomId: string, studentId: string) => {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${classroomId}::text || ':' || ${studentId}::text, 0))`;
};

/**
 * Lock several students' ledgers in one classroom, for a transaction that
 * writes to all of them (a team's grade). Each id is locked once, in sorted
 * order, so two transactions over overlapping sets of students always take
 * their locks in the same order and cannot wait on each other in a cycle.
 */
export const lockLedgers = async (tx: LedgerTx, classroomId: string, studentIds: string[]) => {
  for (const studentId of [...new Set(studentIds)].sort()) {
    await lockLedger(tx, classroomId, studentId);
  }
};

/**
 * Serialize grade changes on one submission (GitRepoAssignment). Grade
 * transactions take this first, before any ledger lock, so two grade changes
 * on the same submission run one after the other even when it pays nobody (a
 * repo with no owner, or a team with no members) and so takes no ledger lock.
 * Purchases and cancels take only ledger locks, so the order of locks stays
 * the same everywhere. An advisory lock, not a row lock on the submission:
 * ledger inserts already take key-share locks on that row.
 */
export const lockSubmission = async (tx: LedgerTx, gitRepoAssignmentId: string) => {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('gra:' || ${gitRepoAssignmentId}::text, 0))`;
};

/** The latest row of a student's ledger. Call only after `lockLedger`. */
const findLatest = (tx: LedgerTx, classroomId: string, studentId: string) =>
  tx.tokenTransaction.findFirst({
    where: { classroom_id: classroomId, student_id: studentId },
    orderBy: LATEST_FIRST,
  });

/**
 * created_at for a new ledger row: now, but always strictly after the latest
 * row it was computed from, so the ledger's order is the order rows were
 * written in. A default timestamp comes from whichever clock fills it (the
 * writing process, or the database at transaction start), and two rows can
 * land in the same millisecond; either could sort a new row at or before the
 * one it was computed from. The column keeps milliseconds, hence +1 ms.
 */
const nextCreatedAt = (latest: { created_at: Date } | null) =>
  new Date(Math.max(Date.now(), latest ? latest.created_at.getTime() + 1 : 0));

export const getBalance = async (classroomId: string, studentId: string) => {
  const transaction = await getPrisma().tokenTransaction.findFirst({
    where: {
      classroom_id: classroomId,
      student_id: studentId,
    },
    orderBy: LATEST_FIRST,
  });

  if (!transaction) {
    return 0;
  }

  return transaction.balance_after;
};

export const updateExtension = async (data: UpdateExtensionInput) => {
  const row = await getPrisma().$transaction(async tx => {
    await lockLedger(tx, data.classroom_id, data.student_id);
    const transaction = await findLatest(tx, data.classroom_id, data.student_id);

    // Handle case where student has no previous transactions
    const studentBalance = transaction?.balance_after || 0;
    const newBalance = studentBalance + data.amount;

    // Validate that balance won't go negative
    if (newBalance < 0) {
      throw new Error(
        `Insufficient token balance. Current balance: ${studentBalance}, attempting to spend: ${Math.abs(data.amount)}`
      );
    }

    return tx.tokenTransaction.create({
      data: {
        classroom_id: data.classroom_id,
        student_id: data.student_id,
        amount: data.amount,
        type: data.type as TokenTransactionType,
        hours_purchased: data.hours_purchased ?? null,
        git_repo_assignment_id: data.git_repo_assignment_id ?? null,
        assignment_id: data.assignment_id ?? null,
        balance_after: newBalance,
        // `description` is non-nullable (@default('')); coalesce a null so it
        // can't trigger Prisma's misleading "Argument `classroom` is missing"
        // error (same guard as assignToStudent).
        description: data.description ?? '',
        created_at: nextCreatedAt(transaction),
      },
    });
  }, LEDGER_TX);
  await queueHoursSync(row);
  return row;
};

/**
 * Extension hours move a deadline, so the late penalty (and a missing
 * submission's zero) of the submission or quiz they were bought on: queue its
 * LMS grade sync. A ledger row without hours changes no grade.
 */
const queueHoursSync = async (row: {
  hours_purchased: number | null;
  git_repo_assignment_id: string | null;
  assignment_id: string | null;
  student_id: string;
}) => {
  if (!row.hours_purchased) return;
  if (row.git_repo_assignment_id) await queueSubmissionSync(row.git_repo_assignment_id);
  else if (row.assignment_id) {
    await queueGradeSync({ assignmentId: row.assignment_id, userIds: [row.student_id] });
  }
};

/**
 * Student purchase of extension hours on a repository submission (the
 * student.$class.assignments purchaseExtensionHours action and MCP
 * extension_purchase call it).
 *
 * Price and eligibility are recomputed HERE from the DB — callers must never
 * trust a client-supplied price. Re-enforces the popover's gates: no late
 * override, a price per hour (the assignment's own tokens_per_hour, else the
 * classroom's default_tokens_per_hour) and a deadline to extend. The balance
 * check runs inside updateExtension's transaction.
 *
 * Hours can be bought at any time: before the deadline (they push the
 * student's own deadline out, which is the cutoff recordPush reads), while the
 * work is late, and after it is submitted or graded (num_late_hours subtracts
 * them, so the late penalty shrinks). There is no cap but the balance.
 *
 * The submission must be the paying student's own: their repo, or a repo of a
 * team they are on. Anything else reads as not found.
 *
 * On a push-mode (REPO) submission, a push the old cutoff left out is
 * re-read once the purchase has committed (`recordPushAfterExtension`).
 *
 * NOTE: callers are responsible for authorizing `studentId` (self-access or
 * teaching-team).
 *
 * Once the purchase has committed, one audit row is written for `actor`
 * (TOKEN_PURCHASE, CREATE, on the new transaction: the submission, hours and
 * amount, plus `student_id` when the actor is not the paying student). A
 * refused purchase writes none; a failed write is logged and reported in
 * `audit`, and the purchase stands.
 */
export const purchaseExtensionHours = async ({
  classroomId,
  studentId,
  gitRepoAssignmentId,
  hours,
  actor,
}: {
  classroomId: string;
  studentId: string;
  gitRepoAssignmentId: string;
  hours: number;
  /** Who the purchase is recorded for; null writes no audit row. */
  actor: AuditActor | null;
}): Promise<{ transaction: LedgerRow; audit: ServiceAudit }> => {
  if (!Number.isInteger(hours) || hours <= 0) {
    throw new Error('Invalid hours: Must be a positive whole number.');
  }

  const repoAssignment = await getPrisma().gitRepoAssignment.findUnique({
    where: { id: gitRepoAssignmentId },
    include: { assignment: true, git_repo: true },
  });
  if (!repoAssignment || repoAssignment.git_repo?.classroom_id !== classroomId) {
    throw new Error('Repository assignment not found.');
  }
  const gitRepo = repoAssignment.git_repo;
  const onTeam =
    gitRepo.student_id !== studentId && gitRepo.team_id
      ? await getPrisma().teamMembership.findFirst({
          where: { team_id: gitRepo.team_id, user_id: studentId },
          select: { id: true },
        })
      : null;
  if (gitRepo.student_id !== studentId && !onTeam) {
    throw new Error('Repository assignment not found.');
  }
  if (repoAssignment.is_late_override) {
    throw new Error('Extensions are unavailable: a late override is in effect.');
  }
  if (!repoAssignment.assignment?.student_deadline) {
    throw new Error('Extensions are unavailable: this assignment has no deadline.');
  }

  // The assignment's own price, else the classroom's default.
  const settings = await getPrisma().classroomSettings.findUnique({
    where: { classroom_id: classroomId },
    select: { default_tokens_per_hour: true },
  });
  const tokensPerHour = effectiveTokensPerHour(
    repoAssignment.assignment?.tokens_per_hour,
    settings?.default_tokens_per_hour
  );
  if (tokensPerHour <= 0) {
    throw new Error('Token cost not configured for this assignment.');
  }

  // Recompute the price; the balance check still runs inside updateExtension.
  const transaction = await updateExtension({
    classroom_id: classroomId,
    student_id: studentId,
    git_repo_assignment_id: repoAssignment.id,
    amount: -(tokensPerHour * hours),
    hours_purchased: hours,
    type: 'PURCHASE',
    description: `Purchase of ${hours} hour(s).`,
  });

  // After the commit: a failed write is reported, never thrown.
  const audit = await recordPurchase(actor, transaction, {
    git_repo_assignment_id: repoAssignment.id,
  });

  // Push mode: a push the old cutoff left out may count now. The purchase has
  // committed, so a failure here is logged, never thrown; the next push
  // stamps the submission as usual.
  if (repoAssignment.assignment.submission_mode === 'REPO') {
    try {
      await recordPushAfterExtension(repoAssignment.id);
    } catch (error) {
      console.error('[token] could not re-read the submission after an extension purchase', {
        gitRepoAssignmentId: repoAssignment.id,
        error: error instanceof Error ? error.message : String(error),
      });
      reportError(error, {
        surface: 'token.extension_resubmit',
        extra: { gitRepoAssignmentId: repoAssignment.id },
      });
    }
  }

  return { transaction, audit };
};

/**
 * Student purchase of extension hours on a QUIZ assignment. The hours move
 * that student's due date on the quiz: every attempt's lateness, and whether
 * a missing attempt counts 0, is measured from `student_deadline` plus the
 * net hours bought (`effectiveDeadline` in @classmoji/utils).
 *
 * Eligibility and price are decided here from the database, never by the
 * caller:
 *   - the assignment is a QUIZ in a module of `classroomId`, and students can
 *     see it (published, opened, quizzes shown in the classroom). Anything
 *     else reads as not found;
 *   - the payer is a STUDENT of the classroom;
 *   - staff have not waived that student's late penalty on it
 *     (`QuizLateWaiver`, the repo's late override);
 *   - it has a due date;
 *   - the price per hour (the assignment's own, else the classroom's
 *     default) is above 0.
 * Hours can be bought at any time, before the due date or after a late
 * completion; the close date plays no part. There is no cap but the
 * balance, which `updateExtension` checks under the student's ledger lock.
 *
 * NOTE: callers authorize `studentId`. Quiz hours are bought by the student
 * for themselves: the web action and MCP pass the signed-in student's id.
 *
 * Once the purchase has committed, one audit row is written for `actor`
 * (TOKEN_PURCHASE, CREATE, on the new transaction: the assignment, hours and
 * amount). A refused purchase writes none; a failed write is logged and
 * reported in `audit`, and the purchase stands.
 */
export const purchaseQuizExtensionHours = async ({
  classroomId,
  studentId,
  assignmentId,
  hours,
  actor,
  now = new Date(),
}: {
  classroomId: string;
  studentId: string;
  assignmentId: string;
  hours: number;
  /** Who the purchase is recorded for; null writes no audit row. */
  actor: AuditActor | null;
  now?: Date;
}): Promise<{ transaction: LedgerRow; audit: ServiceAudit }> => {
  if (!Number.isInteger(hours) || hours <= 0) {
    throw new Error('Invalid hours: Must be a positive whole number.');
  }
  if (typeof studentId !== 'string' || !studentId) {
    throw new Error('Invalid student ID.');
  }

  const prisma = getPrisma();
  const assignment = await prisma.assignment.findUnique({
    where: { id: assignmentId },
    select: {
      id: true,
      type: true,
      title: true,
      is_published: true,
      release_at: true,
      student_deadline: true,
      tokens_per_hour: true,
      module: { select: { classroom_id: true } },
    },
  });
  if (!assignment || assignment.module.classroom_id !== classroomId || assignment.type !== 'QUIZ') {
    throw new Error('Quiz assignment not found.');
  }
  const quizzesVisible = await quizzesVisibleOrThrow(classroomId);
  if (!openToStudents(assignment, now, { quizzesVisible })) {
    throw new Error('Quiz assignment not found.');
  }

  const [membership, settings, waiver] = await Promise.all([
    prisma.classroomMembership.findFirst({
      where: { classroom_id: classroomId, user_id: studentId, role: 'STUDENT' },
      select: { id: true },
    }),
    prisma.classroomSettings.findUnique({
      where: { classroom_id: classroomId },
      select: { default_tokens_per_hour: true },
    }),
    // Staff waived this student's late penalty on the quiz (`QuizLateWaiver`).
    prisma.quizLateWaiver.findFirst({
      where: { classroom_id: classroomId, assignment_id: assignment.id, student_id: studentId },
      select: { id: true },
    }),
  ]);
  if (!membership) {
    throw new Error('Extensions are unavailable: only students buy extension hours.');
  }
  // As on a repo submission with a late override: nothing is late, so there
  // is nothing for hours to buy.
  if (waiver) {
    throw new Error('Extensions are unavailable: a late override is in effect.');
  }
  if (!assignment.student_deadline) {
    throw new Error('Extensions are unavailable: this assignment has no deadline.');
  }

  const tokensPerHour = effectiveTokensPerHour(
    assignment.tokens_per_hour,
    settings?.default_tokens_per_hour
  );
  if (tokensPerHour <= 0) {
    throw new Error('Token cost not configured for this assignment.');
  }

  const transaction = await updateExtension({
    classroom_id: classroomId,
    student_id: studentId,
    assignment_id: assignment.id,
    amount: -(tokensPerHour * hours),
    hours_purchased: hours,
    type: 'PURCHASE',
    description: quizExtensionDescription(assignment.title, hours),
  });

  // After the commit: a failed write is reported, never thrown.
  const audit = await recordPurchase(actor, transaction, { assignment_id: assignment.id });
  return { transaction, audit };
};

/** A ledger row as the token service writes and returns it: a purchase, refund or grant. */
type LedgerRow = Awaited<ReturnType<typeof updateExtension>>;

/**
 * The TOKEN_PURCHASE row of a purchase that has committed: what it was bought
 * on, the hours and the amount (negative: tokens spent), and the paying
 * student when the actor is someone else (staff buying for a student).
 */
const recordPurchase = (
  actor: AuditActor | null,
  transaction: LedgerRow,
  target: { git_repo_assignment_id: string } | { assignment_id: string }
): Promise<ServiceAudit> =>
  recordForActor(actor, {
    classroomId: transaction.classroom_id,
    resourceType: 'TOKEN_PURCHASE',
    resourceId: transaction.id,
    action: 'CREATE',
    data: {
      ...target,
      hours: transaction.hours_purchased,
      amount: transaction.amount,
      ...(actor && actor.userId !== transaction.student_id
        ? { student_id: transaction.student_id }
        : {}),
    },
  });

/**
 * student id → the net extension hours each student has bought on one quiz
 * assignment (purchases minus refunds; read through `effectiveDeadline` /
 * `lateHours`, which floor it at 0). A student with no purchase has no key.
 */
export const netQuizExtensionHoursByStudent = async ({
  classroomId,
  assignmentId,
}: {
  classroomId: string;
  assignmentId: string;
}): Promise<Map<string, number>> => {
  const rows = await getPrisma().tokenTransaction.groupBy({
    by: ['student_id'],
    where: { classroom_id: classroomId, assignment_id: assignmentId },
    _sum: { hours_purchased: true },
  });
  return new Map(rows.map(row => [row.student_id, row._sum.hours_purchased ?? 0]));
};

/**
 * Cancel a purchase of extension hours and refund it, exactly once. Only a
 * PURCHASE that is not yet cancelled qualifies; the flip to `is_cancelled` is
 * conditional and shares a DB transaction with the REFUND row, so a repeated
 * or concurrent request finds nothing to flip and refunds nothing. The REFUND
 * carries the hours as a negative, which takes the extension back wherever
 * hours are summed.
 *
 * Once the refund has committed, one audit row is written for `actor`
 * (TOKEN_TRANSACTION, UPDATE, on the cancelled purchase: the paying student,
 * the refund's id, the tokens returned and the hours taken back, and what the
 * purchase was for). A refused cancel writes none; a failed write is logged
 * and reported in `audit`, and the refund stands.
 */
export const cancelPurchase = async (
  transactionId: string,
  {
    actor,
  }: {
    /** Who the cancel is recorded for; null writes no audit row. */
    actor: AuditActor | null;
  }
): Promise<{ refund: LedgerRow; audit: ServiceAudit }> => {
  const refund = await getPrisma().$transaction(async tx => {
    // The ledger to lock is the purchase's; a row's classroom and student
    // never change, so they can be read before the lock.
    const owner = await tx.tokenTransaction.findUnique({
      where: { id: transactionId },
      select: { classroom_id: true, student_id: true },
    });
    if (!owner) {
      throw new Error('Only a purchase that is not already cancelled can be cancelled.');
    }
    await lockLedger(tx, owner.classroom_id, owner.student_id);

    const flipped = await tx.tokenTransaction.updateMany({
      where: { id: transactionId, type: 'PURCHASE', is_cancelled: false },
      data: { is_cancelled: true },
    });
    if (flipped.count !== 1) {
      throw new Error('Only a purchase that is not already cancelled can be cancelled.');
    }

    const purchase = await tx.tokenTransaction.findUniqueOrThrow({
      where: { id: transactionId },
      include: { assignment: { select: { title: true } } },
    });
    const latest = await findLatest(tx, purchase.classroom_id, purchase.student_id);
    const refund = Math.abs(purchase.amount);
    const hours = purchase.hours_purchased ?? 0;

    // A quiz refund keeps a readable title like its purchase: the live title
    // while the assignment exists, else the one the purchase was written with.
    const quizTitle =
      purchase.assignment?.title ??
      (purchase.git_repo_assignment_id
        ? null
        : titleFromQuizExtensionDescription(purchase.description));
    const description =
      quizTitle !== null
        ? quizExtensionDescription(quizTitle, -hours)
        : `Refund of ${hours} hours.`;

    return tx.tokenTransaction.create({
      data: {
        classroom_id: purchase.classroom_id,
        student_id: purchase.student_id,
        git_repo_assignment_id: purchase.git_repo_assignment_id,
        assignment_id: purchase.assignment_id,
        amount: refund,
        hours_purchased: 0 - hours,
        type: 'REFUND',
        balance_after: (latest?.balance_after ?? 0) + refund,
        description,
        created_at: nextCreatedAt(latest),
      },
    });
  }, LEDGER_TX);
  await queueHoursSync(refund);

  // After the commit: a failed write is reported, never thrown. The refund
  // row carries the purchase's classroom, student and target.
  const audit = await recordForActor(actor, {
    classroomId: refund.classroom_id,
    resourceType: 'TOKEN_TRANSACTION',
    resourceId: transactionId,
    action: 'UPDATE',
    data: {
      event: 'purchase_cancelled',
      student_id: refund.student_id,
      refund_transaction_id: refund.id,
      amount: refund.amount,
      hours: refund.hours_purchased,
      ...(refund.git_repo_assignment_id
        ? { git_repo_assignment_id: refund.git_repo_assignment_id }
        : {}),
      ...(refund.assignment_id ? { assignment_id: refund.assignment_id } : {}),
    },
  });
  return { refund, audit };
};

export const findTransactions = async (query: Prisma.TokenTransactionWhereInput) => {
  return withLogins(
    await getPrisma().tokenTransaction.findMany({
      where: query,
      include: {
        student: { select: USER_STAFF_VIEW_SELECT },
        git_repo_assignment: {
          include: {
            assignment: true,
          },
        },
        // A quiz extension's assignment: the tokens log names it.
        assignment: { select: { id: true, title: true, type: true } },
        assignment_grade: true,
      },
      orderBy: LATEST_FIRST,
    })
  );
};

/** The write behind assignToStudent. Call only after `lockLedger`. */
const appendToLedger = async (tx: LedgerTx, data: AssignToStudentInput) => {
  const transaction = await findLatest(tx, data.classroomId, data.studentId);

  const studentBalance = transaction?.balance_after || 0;
  const newBalance = studentBalance + data.amount;

  return tx.tokenTransaction.create({
    data: {
      type: (data.type as TokenTransactionType) || 'GAIN',
      amount: data.amount,
      balance_after: newBalance,
      student_id: data.studentId,
      classroom_id: data.classroomId,
      // `description` is a non-nullable column (@default('')). A null here makes
      // Prisma's create validation fail with a misleading "Argument `classroom`
      // is missing", so coalesce null/undefined to an empty string.
      description: data.description ?? '',
      git_repo_assignment_id: data.repositoryAssignmentId,
      created_at: nextCreatedAt(transaction),
    },
  });
};

/**
 * Append a row to a student's ledger. Without `tx` it runs in its own
 * transaction and takes the student's ledger lock. With `tx` it writes inside
 * the caller's transaction, so the row commits or rolls back with the rest of
 * the caller's work; the caller must already hold the lock (`lockLedgers`)
 * and run at read committed.
 */
export const assignToStudent = async (data: AssignToStudentInput, tx?: LedgerTx) => {
  if (tx) return appendToLedger(tx, data);
  return getPrisma().$transaction(async ownTx => {
    await lockLedger(ownTx, data.classroomId, data.studentId);
    return appendToLedger(ownTx, data);
  }, LEDGER_TX);
};

/**
 * Staff grant tokens to one student (GAIN): `assignToStudent` in its own
 * transaction under the student's ledger lock, then, once it has committed,
 * one audit row for `actor` (TOKEN_GRANT, CREATE, on the new transaction: the
 * student and the amount; never the description). The MCP `token_grant` tool
 * and the `assign_tokens_to_student` run (the web's grant form, one run per
 * student) call it; a grade's reward is paid by `assignToStudent` inside the
 * grade's transaction and recorded with the grade. A failed write is logged
 * and reported in `audit`; the grant stands.
 *
 * NOTE: callers authorize the grant and check that `studentId` is a student
 * of `classroomId`.
 */
export const grantTokens = async ({
  classroomId,
  studentId,
  amount,
  description,
  actor,
}: {
  classroomId: string;
  studentId: string;
  amount: number;
  description?: string;
  /** Who the grant is recorded for; null writes no audit row. */
  actor: AuditActor | null;
}): Promise<{ transaction: LedgerRow; audit: ServiceAudit }> => {
  const transaction = await assignToStudent({
    classroomId,
    studentId,
    amount,
    type: 'GAIN',
    ...(description !== undefined ? { description } : {}),
  });
  const audit = await recordForActor(actor, {
    classroomId: transaction.classroom_id,
    resourceType: 'TOKEN_GRANT',
    resourceId: transaction.id,
    action: 'CREATE',
    data: { student_id: transaction.student_id, amount: transaction.amount },
  });
  return { transaction, audit };
};

export const updateTransaction = async (id: string, data: Record<string, unknown>) => {
  const row = await getPrisma().tokenTransaction.update({
    where: { id },
    data: data as Prisma.TokenTransactionUncheckedUpdateInput,
  });
  await queueHoursSync(row);
  return row;
};

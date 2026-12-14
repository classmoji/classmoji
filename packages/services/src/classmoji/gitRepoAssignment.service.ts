/**
 * GitRepoAssignment Service (formerly RepositoryIssue)
 *
 * A GitRepoAssignment represents a student's instance of an Assignment.
 * It tracks their progress, grades, and submission status.
 */
import getPrisma, {
  GIT_IDENTITY,
  USER_PUBLIC_SELECT,
  USER_STAFF_VIEW_SELECT,
} from '@classmoji/database';
import {
  CLASSMOJI_BOT_EMAIL,
  extendedDeadlineMs,
  isPastDeadlineIgnoringOverride,
  isStudentCommit,
  repoNamespace,
  withLogins,
} from '@classmoji/utils';
import { findClassroomGitProvider } from './classroomGitProvider.ts';
import { isScopedId } from './scopedId.ts';
import { onRosterOf, onRosterRepoWhere, realRosterRepoWhere } from './gitRepo.service.ts';
import type { GitProvider, IssueStatus, Prisma } from '@classmoji/database/client';
import { getGitProvider } from '../git/index.ts';
import {
  addServiceAudit,
  NO_SERVICE_AUDIT,
  recordForActor,
  recordSystem,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';
import { auditLabel, auditSender } from './auditLabel.ts';
import { queueScopes, queueSubmissionSync, scopesBeforeDelete } from './ltiGradeQueue.ts';

// The roster rule lives with the repos; re-exported for the callers that had it here.
export { onRosterRepoWhere };

/** The Prisma client, or an interactive transaction's client. */
type Db = Prisma.TransactionClient;

/**
 * Options for the webhook transactions that lock a submission row (a push, an
 * issue closed, reopened or deleted), the same as a grade transaction's
 * (GRADE_TX in helper/index.ts): read committed, which lock-then-read relies
 * on; up to 5 s to get a pooled connection (Prisma's default is 2 s); and up
 * to 15 s for the transaction, the longest a grade transaction may run, so a
 * wait behind another writer of the same row fails only when that writer
 * itself would have.
 */
const SUBMISSION_WEBHOOK_TX = {
  isolationLevel: 'ReadCommitted' as Prisma.TransactionIsolationLevel,
  maxWait: 5_000,
  timeout: 15_000,
};

/**
 * Options for a person's delete of submissions with their snapshot
 * (`deleteWithSnapshot`, `gitRepo.deleteInClassroomWithSnapshot`): read
 * committed, as above, and up to 5 minutes for the transaction. The delete
 * cascades through each submission's rows, and each deleted submission scans
 * the grades that reference it, so a repository with many submissions in a
 * large database takes far longer than 15 s. Before these deletes read their
 * snapshot in a transaction, they were plain statements with no limit; a
 * short one would make such a delete fail on every retry.
 */
export const SUBMISSION_DELETE_TX = {
  isolationLevel: 'ReadCommitted' as Prisma.TransactionIsolationLevel,
  maxWait: 5_000,
  timeout: 5 * 60_000,
};

/**
 * The system source of a submission change no person in Classmoji made (a
 * webhook's task or a scheduled poll): the task id, and the Github login of
 * the webhook's sender when there is one.
 */
export interface SubmissionSystemSource {
  source: string;
  sender?: unknown;
}

interface GitRepoAssignmentCreateData extends Omit<
  Prisma.GitRepoAssignmentUncheckedCreateInput,
  'provider'
> {
  provider: GitProvider | string;
}

interface GitRepoAssignmentUpdateData extends Omit<Prisma.GitRepoAssignmentUpdateInput, 'status'> {
  status?: IssueStatus | string;
}

/**
 * Find a GitRepoAssignment by ID
 * @param {string} id - UUID of the GitRepoAssignment
 * @returns {Promise<Object|null>}
 */
export const findById = async (id: string) => {
  return withLogins(
    await getPrisma().gitRepoAssignment.findUnique({
      where: { id },
      include: {
        assignment: true,
        git_repo: true,
        grades: {
          include: {
            grader: { include: GIT_IDENTITY },
          },
        },
        graders: {
          include: {
            grader: { include: GIT_IDENTITY },
          },
        },
      },
    })
  );
};

/**
 * Find one submission (GitRepoAssignment) of a classroom, through its git
 * repo's classroom, optionally narrowed to one Repository or one Assignment.
 *
 * Returns null — without querying — when an id is not a non-empty string:
 * Prisma drops an `undefined` value from a `where`, and an id field also
 * accepts a filter object, so an unchecked value would match an arbitrary
 * submission of the classroom.
 *
 * Includes the git repo (its stored name) and the assigned graders with their
 * users (their stored logins).
 */
export const findByIdInClassroom = async (
  id: unknown,
  classroomId: string,
  options: { repositoryId?: string; assignmentId?: string } = {}
) => {
  if (!isScopedId(id) || !isScopedId(classroomId)) return null;
  const { repositoryId, assignmentId } = options;
  if (repositoryId !== undefined && !isScopedId(repositoryId)) return null;
  if (assignmentId !== undefined && !isScopedId(assignmentId)) return null;

  const row = await getPrisma().gitRepoAssignment.findFirst({
    where: {
      id,
      ...(assignmentId ? { assignment_id: assignmentId } : {}),
      git_repo: {
        classroom_id: classroomId,
        ...(repositoryId ? { repository_id: repositoryId } : {}),
      },
    },
    include: {
      git_repo: true,
      graders: { include: { grader: { include: GIT_IDENTITY } } },
    },
  });
  return withLogins(row, await findClassroomGitProvider(classroomId));
};

/**
 * Find a GitRepoAssignment by provider and provider_id
 * Used for webhook lookups
 * @param {string} provider - Git provider (GITHUB, GITLAB, etc.)
 * @param {string} providerId - Provider-specific issue ID
 * @returns {Promise<Object|null>}
 */
export const findByProviderId = async (provider: GitProvider, providerId: string) => {
  return withLogins(
    await getPrisma().gitRepoAssignment.findUnique({
      where: {
        provider_provider_id: {
          provider,
          provider_id: providerId,
        },
      },
      include: {
        assignment: {
          include: {
            repository: {
              include: {
                classroom: {
                  include: {
                    git_organization: true,
                  },
                },
              },
            },
          },
        },
        git_repo: {
          include: {
            student: { include: GIT_IDENTITY },
            team: true,
          },
        },
        grades: {
          include: {
            grader: { include: GIT_IDENTITY },
          },
        },
      },
    })
  );
};

/**
 * Find GitRepoAssignments by query
 * @param {Object} query - Prisma where clause
 * @returns {Promise<Object|null>}
 */
export const findFirst = async (query: Prisma.GitRepoAssignmentWhereInput) => {
  return getPrisma().gitRepoAssignment.findFirst({
    where: query,
    include: {
      assignment: true,
      git_repo: true,
    },
  });
};

/**
 * Find all GitRepoAssignments for a classroom, removed students' left out
 * (onRosterRepoWhere).
 * @param {string} classroomId - UUID of the Classroom
 * @returns {Promise<Object[]>}
 */
export const findByClassroomId = async (classroomId: string) => {
  return withLogins(
    await getPrisma().gitRepoAssignment.findMany({
      where: { git_repo: onRosterRepoWhere(classroomId) },
      include: {
        assignment: true,
        // Commit count for the repository column, as of the last refresh.
        analytics_snapshot: {
          select: { total_commits: true, last_commit_at: true, fetched_at: true },
        },
        // Purchased extension hours, for lateness (is_late, num_late_hours).
        token_transactions: { select: { hours_purchased: true } },
        // Staff-facing: graders as anyone sees them, students with the contact
        // columns staff may read.
        grades: {
          include: {
            token_transaction: true,
            grader: { select: USER_PUBLIC_SELECT },
          },
        },
        graders: {
          include: {
            grader: { select: USER_PUBLIC_SELECT },
          },
        },
        git_repo: {
          include: {
            repository: true,
            student: { select: USER_STAFF_VIEW_SELECT },
            team: true,
          },
        },
      },
    })
  );
};

/**
 * Find all GitRepoAssignments for an Assignment
 * @param {string} assignmentId - UUID of the Assignment
 * @param {string} [classroomSlug] - Optional classroom slug filter
 * @param {string} [classroomId] - Optional classroom id filter. Preferred by
 *   callers that already hold the id: it scopes on the primary key rather than
 *   on a slug, and combines with the slug filter when both are supplied.
 * @returns {Promise<Object[]>}
 */
export const findByAssignmentId = async (
  assignmentId: string,
  classroomSlug: string | null = null,
  classroomId: string | null = null,
  /**
   * Leave out removed students' repos (onRosterRepoWhere); needs classroomId.
   * `realOnly` also leaves out the test student's (realRosterRepoWhere).
   */
  { onRosterOnly = false, realOnly = false }: { onRosterOnly?: boolean; realOnly?: boolean } = {}
) => {
  const where: Prisma.GitRepoAssignmentWhereInput = { assignment_id: assignmentId };

  if (classroomSlug || classroomId) {
    where.git_repo = {
      ...(classroomSlug ? { classroom: { slug: classroomSlug } } : {}),
      ...(classroomId
        ? realOnly
          ? realRosterRepoWhere(classroomId)
          : onRosterOnly
            ? onRosterRepoWhere(classroomId)
            : { classroom_id: classroomId }
        : {}),
    };
  }

  const rows = await getPrisma().gitRepoAssignment.findMany({
    where,
    include: {
      git_repo: true,
      graders: {
        include: {
          grader: { include: GIT_IDENTITY },
        },
      },
    },
  });
  // A grader's `login` is their username on the classroom's provider: it is
  // what gets assigned on the issue.
  if (rows.length === 0) return withLogins(rows);
  return withLogins(rows, await findClassroomGitProvider(rows[0].git_repo.classroom_id));
};

/**
 * What the student's "new regrade request" form lists for one submission: its
 * id (the value the form posts back) and its assignment's title (the label).
 */
const REGRADE_OPTION_SELECT = {
  id: true,
  assignment: { select: { title: true } },
} satisfies Prisma.GitRepoAssignmentSelect;

/**
 * Submissions matching `query` in the shape of a regrade-request option
 * (`REGRADE_OPTION_SELECT`), newest deadline first like `findForUser`.
 */
export const findRegradeOptions = async (query: Prisma.GitRepoAssignmentWhereInput) => {
  return getPrisma().gitRepoAssignment.findMany({
    where: query,
    select: REGRADE_OPTION_SELECT,
    orderBy: { assignment: { student_deadline: 'desc' } },
  });
};

/**
 * What a new repo regrade request reads of its submission: the scoping the
 * caller checks (repo's classroom, student and team), the grades it
 * snapshots, and what the `request_regrade` task reads to email the assigned
 * graders.
 */
const REGRADE_REQUEST_SELECT = {
  id: true,
  provider_issue_number: true,
  git_repo: { select: { name: true, classroom_id: true, student_id: true, team_id: true } },
  assignment: { select: { title: true } },
  graders: { select: { grader: { select: { name: true, email: true } } } },
  grades: { select: { emoji: true } },
} satisfies Prisma.GitRepoAssignmentSelect;

/** One submission as a new repo regrade request reads it, or null. */
export const findForRegradeRequest = async (id: unknown) => {
  if (!isScopedId(id)) return null;
  return getPrisma().gitRepoAssignment.findUnique({
    where: { id },
    select: REGRADE_REQUEST_SELECT,
  });
};

export { regradeTaskSubmission, type RegradeTaskSubmission } from './regradeTaskPayload.ts';

/**
 * Find GitRepoAssignments for a user
 * @param {Object} query - Prisma where clause
 * @returns {Promise<Object[]>}
 */
export const findForUser = async (query: Prisma.GitRepoAssignmentWhereInput) => {
  return withLogins(
    await getPrisma().gitRepoAssignment.findMany({
      where: query,
      include: {
        token_transactions: true,
        // Commit count for the student's repository link.
        analytics_snapshot: {
          select: { total_commits: true, last_commit_at: true, fetched_at: true },
        },
        git_repo: {
          include: {
            student: { select: USER_STAFF_VIEW_SELECT },
            repository: true,
            // What a repository link is built from (`gitContextFor`), no more.
            classroom: { select: CLASSROOM_LINK_SELECT },
          },
        },
        assignment: true,
        graders: {
          include: {
            grader: { select: USER_PUBLIC_SELECT },
          },
        },
        grades: {
          include: {
            grader: { select: USER_PUBLIC_SELECT },
            token_transaction: true,
          },
        },
      },
      orderBy: {
        assignment: {
          student_deadline: 'desc',
        },
      },
    })
  );
};

/**
 * The classroom of a submission's repository as a read returns it: enough to
 * build links to the repository (`gitContextFor`), and no organization
 * credential or classroom setting.
 */
const CLASSROOM_LINK_SELECT = {
  id: true,
  slug: true,
  name: true,
  git_namespace: true,
  git_organization: {
    select: { id: true, login: true, provider: true, provider_id: true, base_url: true },
  },
} satisfies Prisma.ClassroomSelect;

/**
 * Create a GitRepoAssignment
 * @param {Object} data - GitRepoAssignment data
 * @returns {Promise<Object>}
 */
export const create = async (data: GitRepoAssignmentCreateData) => {
  const provider = data.provider as GitProvider;

  // A submission row joins a student's repo to an assignment, and both belong
  // to a classroom. Nothing in the schema stops those classrooms differing, and
  // when they do the row leaks one classroom's grades into another's views —
  // the student dashboard reads submissions by the REPO's classroom but renders
  // the ASSIGNMENT's title and grades. Refuse rather than write it.
  const [repo, assignment] = await Promise.all([
    getPrisma().gitRepo.findUnique({
      where: { id: data.git_repo_id },
      select: { classroom_id: true },
    }),
    getPrisma().assignment.findUnique({
      where: { id: data.assignment_id },
      select: { module: { select: { classroom_id: true } } },
    }),
  ]);
  if (repo && assignment && repo.classroom_id !== assignment.module.classroom_id) {
    throw new Error(
      `Refusing to link assignment ${data.assignment_id} to a repo in another classroom ` +
        `(${assignment.module.classroom_id} vs ${repo.classroom_id})`
    );
  }

  const pair = {
    git_repo_id_assignment_id: {
      git_repo_id: data.git_repo_id,
      assignment_id: data.assignment_id,
    },
  };
  const include = { assignment: true, git_repo: true } as const;
  const issueFields = {
    provider,
    ...(data.provider_id != null ? { provider_id: data.provider_id } : {}),
    ...(data.provider_issue_number != null
      ? { provider_issue_number: data.provider_issue_number }
      : {}),
  };

  // One row per (student repo, assignment) in either submission mode. A retry
  // that adopted an existing GitHub issue may fill in the issue fields; the
  // row's id is never rewritten.
  let row;
  try {
    row = await getPrisma().gitRepoAssignment.upsert({
      where: pair,
      create: { ...data, provider },
      update: issueFields,
      include,
    });
  } catch (error) {
    if ((error as { code?: unknown })?.code !== 'P2002') throw error;
    row = await recoverFromCreateConflict(data, pair, issueFields, include, error);
  }
  // A submission made after its deadline counts as a zero once released.
  await queueSubmissionSync(row.id);
  return row;
};

/**
 * A unique violation out of `create`'s upsert. Because the create sets `id`
 * (the issue id in ISSUE mode), Prisma cannot turn that upsert into one
 * INSERT ... ON CONFLICT: it reads by (git repo, assignment) and then inserts,
 * so two runs for the same pair can both miss the row and both insert. The
 * loser trips the primary key first (Postgres checks the pkey index before the
 * others), which is the "Unique constraint failed on the fields: (`id`)" a
 * concurrent release produced in production.
 *
 * Losing that race is success: the pair's row exists, so return it. It only
 * takes this run's issue fields when it has none of its own, so a row keyed on
 * the winner's issue never ends up pointing at the loser's. Anything else (the
 * issue is already another pair's submission row) is a genuine conflict and
 * is reported with both sides named rather than as a bare P2002.
 */
const recoverFromCreateConflict = async (
  data: GitRepoAssignmentCreateData,
  pair: { git_repo_id_assignment_id: { git_repo_id: string; assignment_id: string } },
  issueFields: Prisma.GitRepoAssignmentUncheckedUpdateInput,
  include: { assignment: true; git_repo: true },
  error: unknown
) => {
  const prisma = getPrisma();
  const existing = await prisma.gitRepoAssignment.findUnique({ where: pair, include });
  if (existing) {
    if (existing.provider_id == null && data.provider_id != null) {
      return prisma.gitRepoAssignment.update({ where: pair, data: issueFields, include });
    }
    return existing;
  }

  const holder = data.provider_id
    ? await prisma.gitRepoAssignment.findFirst({
        where: {
          OR: [
            { provider: data.provider as GitProvider, provider_id: data.provider_id },
            ...(data.id ? [{ id: data.id }] : []),
          ],
        },
        select: { id: true, git_repo_id: true, assignment_id: true },
      })
    : null;
  if (holder) {
    throw new Error(
      `Issue ${data.provider_id} is already the submission row ${holder.id} for ` +
        `repo ${holder.git_repo_id} / assignment ${holder.assignment_id}; refusing to ` +
        `reuse it for repo ${data.git_repo_id} / assignment ${data.assignment_id}`,
      { cause: error }
    );
  }
  throw error;
};

/**
 * A push to a student repo is the submission for every published REPO-mode
 * assignment that submits through it. The latest push BEFORE the deadline is
 * the submission and the deadline freezes it, the way GitHub Classroom
 * treated repos; extension hours the student bought with tokens push their
 * deadline out by that many hours. A push AFTER that cutoff only counts when
 * the row has no submission yet: it becomes a late submission (the late
 * penalty applies, or the instructor waives it) rather than leaving the
 * student at "Not submitted". An on-time submission is never replaced by a
 * late push, a row with grades is frozen too, and a late-delivered older
 * webhook never moves the time backwards. Returns the rows that changed.
 *
 * With a `system` source (a push webhook's task, the Gitlab poll), each
 * submission whose time this push FIRST set gets one system row
 * (GIT_REPO_ASSIGNMENT / UPDATE, with `late`); a push that moves an existing
 * submission's time is not recorded.
 */
export const recordPush = async (
  gitRepoId: string,
  pushedAt: Date,
  system?: SubmissionSystemSource
) => {
  const prisma = getPrisma();
  const candidates = await prisma.gitRepoAssignment.findMany({
    where: {
      git_repo_id: gitRepoId,
      assignment: { type: 'REPO', submission_mode: 'REPO', is_published: true },
      OR: [
        // Never submitted: the first push is the submission, graded or not.
        // A grade given before any push must not leave the row stuck at
        // "Not submitted" forever.
        { closed_at: null },
        // Already submitted: a later push may move the time only while the
        // row is ungraded; once graded, the submission is frozen.
        { closed_at: { lt: pushedAt }, grades: { none: {} } },
      ],
    },
    select: {
      id: true,
      closed_at: true,
      assignment: { select: { student_deadline: true } },
      // Every row, not PURCHASE alone: a cancelled purchase leaves a REFUND
      // with negative hours, which takes its extension back.
      token_transactions: { select: { hours_purchased: true } },
      // The classroom a system row for this push goes to (one repo, one classroom).
      git_repo: { select: { classroom_id: true } },
    },
  });
  const inTime: string[] = [];
  const lateFirst: string[] = [];
  for (const c of candidates) {
    const cutoff = extendedDeadlineMs(c.assignment.student_deadline, c.token_transactions);
    if (cutoff === null || pushedAt.getTime() <= cutoff) inTime.push(c.id);
    // Past the cutoff: a first push is a late submission; an existing one stays.
    else if (c.closed_at === null) lateFirst.push(c.id);
  }
  if (inTime.length === 0 && lateFirst.length === 0) return [];
  // The write repeats the read's conditions, so a newer push or a grade that
  // lands between the two wins: this push never moves a submission back in
  // time, never unfreezes a graded row, and a late push never replaces a
  // submission that appeared meanwhile.
  const write = (db: Db) =>
    db.gitRepoAssignment.updateManyAndReturn({
      where: {
        OR: [
          ...(inTime.length
            ? [
                {
                  id: { in: inTime },
                  OR: [{ closed_at: null }, { closed_at: { lt: pushedAt }, grades: { none: {} } }],
                },
              ]
            : []),
          ...(lateFirst.length ? [{ id: { in: lateFirst }, closed_at: null }] : []),
        ],
      },
      data: { status: 'CLOSED', closed_at: pushedAt },
      select: { id: true, assignment_id: true },
    });
  if (!system) {
    const rows = await write(prisma);
    await queueSubmissionSync(rows.map(row => row.id));
    return rows.map(row => ({ id: row.id }));
  }

  // With a system source the same write runs under a lock on the rows it may
  // change (in id order), after reading their submission time: a row is
  // recorded only when this write FIRST set its time (it held none just
  // before). A push that only moves the time of an ungraded submission is not
  // recorded: the submission keeps one time, and the provider keeps the
  // pushes.
  //
  // FOR NO KEY UPDATE, the lock the UPDATE itself takes, not FOR UPDATE: it
  // waits for another write of these rows (so `closed_at` cannot change
  // between the read and the write) but not for a transaction that inserts a
  // row referencing one (a grade, a token purchase, a grader), whose key-share
  // lock FOR UPDATE would wait behind. A grade that has not committed yet is
  // decided by the write's own WHERE, as without the lock.
  const ids = [...inTime, ...lateFirst].sort();
  const { held, changed } = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM git_repo_assignments WHERE id = ANY(${ids}::text[]) ORDER BY id FOR NO KEY UPDATE`;
    const before = await tx.gitRepoAssignment.findMany({
      where: { id: { in: ids } },
      select: { id: true, closed_at: true },
    });
    const changed = await write(tx);
    return { held: new Set(before.filter(row => row.closed_at).map(row => row.id)), changed };
  }, SUBMISSION_WEBHOOK_TX);
  const classroomId = candidates[0]?.git_repo?.classroom_id;
  if (classroomId) {
    const sender = auditSender(system.sender);
    const late = new Set(lateFirst);
    // The rows the write changed, never the candidates: a row a newer push
    // or a grade claimed between the read and the write is not this push's.
    for (const row of changed) {
      if (held.has(row.id)) continue;
      await recordSystem({
        classroomId,
        action: 'UPDATE',
        resourceType: 'GIT_REPO_ASSIGNMENT',
        resourceId: row.id,
        source: system.source,
        data: {
          event: 'push_submission',
          git_repo_id: gitRepoId,
          assignment_id: row.assignment_id,
          closed_at: pushedAt.toISOString(),
          late: late.has(row.id),
          ...(sender ? { sender } : {}),
        },
      });
    }
  }
  // After the audit rows, which a retry could not write again.
  await queueSubmissionSync(changed.map(row => row.id));
  return changed.map(row => ({ id: row.id }));
};

/**
 * The identity the provisioning task commits as when it copies the template
 * into a student repo (see packages/tasks createRepository). Its commits are
 * never a student's push.
 */
// Defined beside the commit rule in @classmoji/utils (`isStudentCommit`); kept
// exported here for the callers that import it from the services.
export { CLASSMOJI_BOT_EMAIL };

/**
 * A push-mode submission row created for a repo that already holds work: the
 * student's latest push before the deadline counts as their submission,
 * exactly as one arriving through the webhook would. Reads the repo's recent
 * commits and skips what is not the student's: bot commits (autograding
 * workflow pushes), the Classmoji Bot's own template commit, and anything
 * dated before the repo existed (the template's history, pushed as-is). A
 * student who pushes seconds after provisioning still counts; an earlier
 * two-minute grace window used to swallow that push. Only fills an empty
 * `closed_at`; a push after the deadline is recorded as a late submission,
 * as the webhook path does. Returns the time recorded, or null.
 */
export const recordExistingPush = async (
  gitRepoAssignmentId: string,
  /**
   * Who the submission time this call sets is recorded for: `actor` when the
   * run acts for a person, else a system row under `source` (the calling
   * task's id). Absent (an operator's backfill script): nothing is recorded.
   */
  audit?: { source: string; actor?: AuditActor | null }
) => {
  const prisma = getPrisma();
  const row = await prisma.gitRepoAssignment.findUnique({
    where: { id: gitRepoAssignmentId },
    select: {
      id: true,
      closed_at: true,
      assignment_id: true,
      assignment: { select: { submission_mode: true, student_deadline: true } },
      // Every row, refunds included: whether the time is late (the row's only).
      token_transactions: { select: { hours_purchased: true } },
      git_repo: {
        select: {
          id: true,
          name: true,
          created_at: true,
          classroom_id: true,
          classroom: { select: { git_namespace: true, git_organization: true } },
        },
      },
    },
  });
  if (!row || row.closed_at || row.assignment.submission_mode !== 'REPO') return null;
  const gitOrg = row.git_repo.classroom.git_organization;
  // The org on Github; the class subgroup on GitLab.
  const owner = repoNamespace(row.git_repo.classroom);
  if (!gitOrg?.login || !owner) return null;

  const commits = await getGitProvider(gitOrg).listCommits(owner, row.git_repo.name, {
    maxCommits: 10,
  });
  const own = commits.find(c => isStudentCommit(c, row.git_repo.created_at));
  if (!own) return null;
  const pushedAt = new Date(own.ts);

  const result = await prisma.gitRepoAssignment.updateMany({
    where: { id: row.id, closed_at: null },
    data: { status: 'CLOSED', closed_at: pushedAt },
  });
  if (result.count === 0) return null;
  // This write set the submission's first time (it held none): one row.
  if (audit) {
    const cutoff = extendedDeadlineMs(row.assignment.student_deadline, row.token_transactions);
    const auditRow = {
      classroomId: row.git_repo.classroom_id,
      action: 'UPDATE' as const,
      resourceType: 'GIT_REPO_ASSIGNMENT' as const,
      resourceId: row.id,
      data: {
        event: 'existing_push_submission',
        git_repo_id: row.git_repo.id,
        assignment_id: row.assignment_id,
        closed_at: pushedAt.toISOString(),
        late: cutoff !== null && pushedAt.getTime() > cutoff,
      },
    };
    if (audit.actor) await recordForActor(audit.actor, auditRow);
    else await recordSystem({ ...auditRow, source: audit.source });
  }
  await queueSubmissionSync(row.id);
  return pushedAt;
};

/**
 * Re-read a push-mode submission after the student bought extension hours.
 * A push that came after the old cutoff was ignored by `recordPush` when an
 * on-time submission existed; if the repo's latest push now falls within the
 * deadline plus the purchased hours, it becomes the submission, so the
 * student does not have to push again. Same rules as `recordPush`: only a
 * published REPO-mode row, never a graded one, never a push past the new
 * cutoff, and never a time earlier than the current submission (the write
 * re-checks the last two, so a concurrent push or grade wins).
 *
 * Reads the push time recorded from the provider's push events
 * (`GitRepo.last_push_at`, server time, as `recordPush` receives it), so it
 * makes no network call. Only the latest push is known: when the student
 * pushed again after the new cutoff, nothing changes. Returns the time
 * recorded, or null.
 */
export const recordPushAfterExtension = async (gitRepoAssignmentId: string) => {
  const prisma = getPrisma();
  const row = await prisma.gitRepoAssignment.findUnique({
    where: { id: gitRepoAssignmentId },
    select: {
      id: true,
      closed_at: true,
      assignment: {
        select: { type: true, submission_mode: true, is_published: true, student_deadline: true },
      },
      // Every row, refunds included: a REFUND carries negative hours.
      token_transactions: { select: { hours_purchased: true } },
      git_repo: { select: { last_push_at: true } },
      _count: { select: { grades: true } },
    },
  });
  if (!row) return null;
  const { assignment } = row;
  if (
    assignment.type !== 'REPO' ||
    assignment.submission_mode !== 'REPO' ||
    !assignment.is_published ||
    row._count.grades > 0
  ) {
    return null;
  }
  const pushedAt = row.git_repo.last_push_at;
  if (!pushedAt) return null;
  // No deadline: every push already counts, nothing to re-read.
  const cutoff = extendedDeadlineMs(assignment.student_deadline, row.token_transactions);
  if (cutoff === null || pushedAt.getTime() > cutoff) return null;
  if (row.closed_at && row.closed_at.getTime() >= pushedAt.getTime()) return null;

  const result = await prisma.gitRepoAssignment.updateMany({
    where: {
      id: row.id,
      grades: { none: {} },
      OR: [{ closed_at: null }, { closed_at: { lt: pushedAt } }],
    },
    data: { status: 'CLOSED', closed_at: pushedAt },
  });
  if (result.count === 0) return null;
  await queueSubmissionSync(row.id);
  return pushedAt;
};

/** What an ISSUE-mode webhook did to a submission, as its system row names it. */
export type IssueSubmissionEvent = 'issue_closed' | 'issue_reopened';

/**
 * An issue webhook's change to an ISSUE-mode submission (`issues.closed`,
 * `issues.reopened`): runs `update` with `updates` unchanged, in one
 * transaction that first locks the row and reads its `status` and
 * `closed_at`, and answers what `update` answers (it fails as `update` does,
 * e.g. for an unknown id). Once that has committed, writes one system row
 * (GIT_REPO_ASSIGNMENT / UPDATE) when the stored `status` or `closed_at` is
 * not what was read: the transition this run made (`previous_status` →
 * `status`, both times). A redelivered event, or one whose state another run
 * already wrote, changes neither and records nothing; a close and a reopen
 * delivered together are applied one after the other, each recorded against
 * the state it replaced.
 */
export const recordIssueSubmissionState = async (
  id: string,
  updates: GitRepoAssignmentUpdateData,
  system: SubmissionSystemSource & { event: IssueSubmissionEvent }
) => {
  // FOR NO KEY UPDATE, as the update itself takes: two webhooks of this row
  // run one after the other, but neither waits for a transaction that only
  // inserts a row referencing it (a grade, a token purchase).
  const { before, updated } = await getPrisma().$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM git_repo_assignments WHERE id = ${id} FOR NO KEY UPDATE`;
    const before = await tx.gitRepoAssignment.findUnique({
      where: { id },
      select: { status: true, closed_at: true },
    });
    const updated = await update(id, updates, tx);
    return { before, updated };
  }, SUBMISSION_WEBHOOK_TX);
  const time = (value: Date | null) => (value ? value.getTime() : null);
  if (
    before &&
    (before.status !== updated.status || time(before.closed_at) !== time(updated.closed_at))
  ) {
    const sender = auditSender(system.sender);
    await recordSystem({
      classroomId: updated.git_repo.classroom_id,
      action: 'UPDATE',
      resourceType: 'GIT_REPO_ASSIGNMENT',
      resourceId: updated.id,
      source: system.source,
      data: {
        event: system.event,
        git_repo_id: updated.git_repo_id,
        assignment_id: updated.assignment_id,
        previous_status: before.status,
        status: updated.status,
        previous_closed_at: before.closed_at ? before.closed_at.toISOString() : null,
        closed_at: updated.closed_at ? updated.closed_at.toISOString() : null,
        ...(sender ? { sender } : {}),
      },
    });
    await queueSubmissionSync(updated.id);
  }
  return updated;
};

/**
 * Update a GitRepoAssignment
 * @param {string} id - UUID of the GitRepoAssignment
 * @param {Object} updates - Fields to update
 * @returns {Promise<Object>}
 */
export const update = async (
  id: string,
  updates: GitRepoAssignmentUpdateData,
  // An interactive transaction's client, for a caller that runs this same
  // update under a row lock (`recordIssueSubmissionState`), which queues the
  // LMS grade sync itself once it has committed.
  db?: Db
) => {
  const repositoryAssignmentData = {
    ...updates,
    ...(updates.status && { status: updates.status as IssueStatus }),
  } as Prisma.GitRepoAssignmentUncheckedUpdateInput;

  const updated = await (db ?? getPrisma()).gitRepoAssignment.update({
    where: { id },
    data: repositoryAssignmentData,
    include: {
      assignment: true,
      git_repo: true,
    },
  });
  if (!db) await queueSubmissionSync(updated.id);
  return updated;
};

// Shared with the MCP read surfaces, which shape rows outside this service.
export { isPastDeadlineIgnoringOverride };

export type LateOverrideSelector = { ids: string[] } | { assignmentId: string };

/** How the caller named the rows of a late-override change, as its audit rows say. */
export type LateOverrideMode = 'single' | 'ids' | 'assignment';

export interface LateOverrideResult {
  /** Ids this call actually flipped (returned by the scoped write itself). */
  updatedIds: string[];
  /** Matched ids already at the requested value — not written. */
  unchangedIds: string[];
  /** Requested ids (ids mode only) that are missing or in another classroom. */
  notFoundIds: string[];
  /** Setting only: matched rows skipped because they are not past the deadline. */
  notLateIds: string[];
  /** Setting by assignment only: matched rows skipped because nothing was turned in. */
  notSubmittedIds: string[];
  /** Matched rows past their deadline, ignoring any exemption. */
  lateIds: string[];
}

/** `setLateOverrideInClassroom`'s answer: what it changed and what it recorded. */
export interface LateOverrideOutcome extends LateOverrideResult {
  /** Of `updatedIds`, the ones whose audit row could not be written. */
  auditFailedIds: string[];
  audit: ServiceAudit;
}

/** Late-override audit rows written concurrently per chunk. */
export const LATE_OVERRIDE_AUDIT_CHUNK = 20;

/**
 * One audit row per submission whose exemption a call changed
 * (GIT_REPO_ASSIGNMENT, UPDATE: the field, its new and previous value and how
 * the rows were named), LATE_OVERRIDE_AUDIT_CHUNK at a time in parallel
 * (distinct resource ids, so no row merges into another). Answers the ids
 * whose row could not be written, and the totals.
 */
async function recordLateOverrideRows(
  actor: AuditActor | null,
  classroomId: string,
  ids: string[],
  data: { value: boolean; mode: LateOverrideMode; assignment_id?: string }
): Promise<{ auditFailedIds: string[]; audit: ServiceAudit }> {
  const auditFailedIds: string[] = [];
  let audit = NO_SERVICE_AUDIT;
  if (!actor) return { auditFailedIds, audit };
  for (let i = 0; i < ids.length; i += LATE_OVERRIDE_AUDIT_CHUNK) {
    const chunk = ids.slice(i, i + LATE_OVERRIDE_AUDIT_CHUNK);
    const results = await Promise.all(
      chunk.map(id =>
        recordForActor(actor, {
          classroomId,
          resourceType: 'GIT_REPO_ASSIGNMENT',
          resourceId: id,
          action: 'UPDATE',
          data: { field: 'is_late_override', ...data, previous: !data.value },
        })
      )
    );
    results.forEach((result, index) => {
      audit = addServiceAudit(audit, result);
      if (result.missed > 0) auditFailedIds.push(chunk[index]);
    });
  }
  return { auditFailedIds, audit };
}

const EMPTY_LATE_OVERRIDE_RESULT: LateOverrideResult = {
  updatedIds: [],
  unchangedIds: [],
  notFoundIds: [],
  notLateIds: [],
  notSubmittedIds: [],
  lateIds: [],
};

/**
 * Set or clear the late-penalty exemption on submissions of ONE classroom.
 *
 * Which rows may be written (mirrors when the web offers its waive button —
 * SubmissionsTable / LateOverrideButton show it only on `is_late ||
 * is_late_override` rows):
 *   - SETTING (true) writes only rows past their deadline ignoring any
 *     exemption; the rest come back in `notLateIds`. Exempting an on-time row
 *     would count it as late in getLatePercentage and the dashboard, and label
 *     it "Late waived".
 *   - SETTING by assignment also skips rows with nothing turned in (no
 *     `closed_at`, the field `is_late` uses) → `notSubmittedIds`: an exemption
 *     on an unsubmitted row switches off its `should_be_zero` missing-work zero,
 *     and "waive the late penalty for the class" must not mean "waive missing
 *     work". A row NAMED by id that is unsubmitted but past the deadline is
 *     still written — the web offers waive on exactly that row.
 *   - CLEARING (false) writes any row that currently carries the exemption.
 *
 * Both the read and the write carry `git_repo.classroom_id` in their WHERE
 * clause, so an id from another classroom is never matched, never written, and
 * comes back in `notFoundIds` exactly like an id that does not exist. The
 * eligibility rules run in JS over the scoped read; only the vetted ids reach
 * the write, which also filters on the current value, so `updatedIds` is what
 * the database reports it wrote.
 *
 * After the write, each row it changed gets one audit row for `actor`
 * (`recordLateOverrideRows`; `mode` says how the caller named the rows,
 * derived from the selector when left out). A row that could not be written
 * is named in `auditFailedIds`; the change stands.
 */
export const setLateOverrideInClassroom = async ({
  classroomId,
  selector,
  isLateOverride,
  now = new Date(),
  actor,
  mode,
}: {
  classroomId: string;
  selector: LateOverrideSelector;
  isLateOverride: boolean;
  now?: Date;
  /** Who the change is recorded for; null writes no audit rows. */
  actor: AuditActor | null;
  mode?: LateOverrideMode;
}): Promise<LateOverrideOutcome> => {
  if (!classroomId) throw new Error('setLateOverrideInClassroom requires a classroomId');
  const requestedIds = 'ids' in selector ? [...new Set(selector.ids)] : null;
  if (requestedIds && requestedIds.length === 0) {
    return { ...EMPTY_LATE_OVERRIDE_RESULT, auditFailedIds: [], audit: NO_SERVICE_AUDIT };
  }
  const skipUnsubmitted = isLateOverride && 'assignmentId' in selector;

  const rows = await getPrisma().gitRepoAssignment.findMany({
    where: {
      git_repo: { classroom_id: classroomId },
      ...('ids' in selector
        ? { id: { in: requestedIds ?? [] } }
        : { assignment_id: selector.assignmentId }),
    },
    select: {
      id: true,
      is_late_override: true,
      closed_at: true,
      assignment: { select: { student_deadline: true } },
      token_transactions: { select: { hours_purchased: true } },
    },
  });

  const lateIds = rows.filter(r => isPastDeadlineIgnoringOverride(r, now)).map(r => r.id);
  const late = new Set(lateIds);
  const found = new Set(rows.map(r => r.id));
  const notFoundIds = requestedIds ? requestedIds.filter(id => !found.has(id)) : [];

  // Rows already at the value are left alone (reported unchanged below); of
  // the rest, a SET is vetted against the eligibility rules above.
  const notSubmittedIds: string[] = [];
  const notLateIds: string[] = [];
  const toUpdate: string[] = [];
  for (const r of rows) {
    if (r.is_late_override === isLateOverride) continue;
    if (skipUnsubmitted && !r.closed_at) notSubmittedIds.push(r.id);
    else if (isLateOverride && !late.has(r.id)) notLateIds.push(r.id);
    else toUpdate.push(r.id);
  }

  let updatedIds: string[] = [];
  if (toUpdate.length > 0) {
    const written = await getPrisma().gitRepoAssignment.updateManyAndReturn({
      where: {
        id: { in: toUpdate },
        git_repo: { classroom_id: classroomId },
        is_late_override: !isLateOverride,
      },
      data: { is_late_override: isLateOverride },
      select: { id: true },
    });
    updatedIds = written.map(r => r.id);
  }

  // Everything matched that was neither written nor skipped is already at the
  // value — including a row a concurrent writer flipped between the read and
  // the guarded write (the write's value filter drops it from updatedIds).
  await queueSubmissionSync(updatedIds);
  const settled = new Set([...updatedIds, ...notLateIds, ...notSubmittedIds]);
  const unchangedIds = rows.filter(r => !settled.has(r.id)).map(r => r.id);

  const assignmentId = 'assignmentId' in selector ? selector.assignmentId : undefined;
  const recorded = await recordLateOverrideRows(actor, classroomId, updatedIds, {
    value: isLateOverride,
    mode: mode ?? (assignmentId ? 'assignment' : requestedIds?.length === 1 ? 'single' : 'ids'),
    ...(assignmentId ? { assignment_id: assignmentId } : {}),
  });

  return {
    updatedIds,
    unchangedIds,
    notFoundIds,
    notLateIds,
    notSubmittedIds,
    lateIds,
    ...recorded,
  };
};

/**
 * Set or clear the late-penalty exemption on ONE submission of a classroom,
 * whether or not it is late: the web shield's write (the button shows only on
 * late or exempt rows; `setLateOverrideInClassroom` is the rule that checks
 * lateness). The write is scoped by the classroom and filtered on the current
 * value, so `changed` is what the database reports it wrote, and only a change
 * is recorded for `actor` (the same row `setLateOverrideInClassroom` writes,
 * mode `single`).
 */
export const setLateOverrideForSubmission = async ({
  classroomId,
  gitRepoAssignmentId,
  isLateOverride,
  actor,
}: {
  classroomId: string;
  gitRepoAssignmentId: string;
  isLateOverride: boolean;
  /** Who the change is recorded for; null writes no audit row. */
  actor: AuditActor | null;
}): Promise<{ changed: boolean; audit: ServiceAudit }> => {
  if (!classroomId) throw new Error('setLateOverrideForSubmission requires a classroomId');
  const { count } = await getPrisma().gitRepoAssignment.updateMany({
    where: {
      id: gitRepoAssignmentId,
      git_repo: { classroom_id: classroomId },
      is_late_override: !isLateOverride,
    },
    data: { is_late_override: isLateOverride },
  });
  if (count === 0) return { changed: false, audit: NO_SERVICE_AUDIT };
  await queueSubmissionSync(gitRepoAssignmentId);
  const { audit } = await recordLateOverrideRows(actor, classroomId, [gitRepoAssignmentId], {
    value: isLateOverride,
    mode: 'single',
  });
  return { changed: true, audit };
};

/**
 * Delete a GitRepoAssignment
 * @param {string} id - UUID of the GitRepoAssignment
 * @returns {Promise<Object>}
 */
export const deleteById = async (id: string, db: Db = getPrisma()) => {
  return db.gitRepoAssignment.delete({
    where: { id },
  });
};

/** The most grades a deleted submission's row lists (it also has their count). */
export const DELETED_GRADES_MAX = 20;

/** The longest grade code a row records (an emoji shortcode or `score-N`). */
const GRADE_CODE_MAX = 40;

/**
 * What a submission's delete takes with it, as the delete reads it under the
 * row lock: its grades (the oldest `DELETED_GRADES_MAX`, code and grader id)
 * and how many of each row the schema deletes with it (onDelete: Cascade),
 * its feedback text by id only (never the text). Bounded: the grades are read
 * with `take`, everything else is a count or an id.
 */
export const DELETED_SUBMISSION_SELECT = {
  grades: {
    select: { emoji: true, grader_id: true },
    orderBy: { created_at: 'asc' },
    take: DELETED_GRADES_MAX,
  },
  _count: {
    select: { grades: true, graders: true, regrade_requests: true, token_transactions: true },
  },
  analytics_snapshot: { select: { id: true } },
  feedback: { select: { id: true } },
} satisfies Prisma.GitRepoAssignmentSelect;

/** One submission's part of a delete's snapshot (`DELETED_SUBMISSION_SELECT`). */
export interface DeletedSubmissionRows {
  grades: Array<{ emoji: string; grader_id: string | null }>;
  /** `grades` is the count of all of them; absent, the list is all of them. */
  _count: {
    grades?: number;
    graders: number;
    regrade_requests: number;
    token_transactions: number;
  };
  analytics_snapshot: { id: string } | null;
  /** The submission's in-app feedback (`submission_feedback`), by id. */
  feedback: { id: string } | null;
}

/**
 * The grades and other rows a delete removed with one or more submissions, as
 * its audit row records them: at most `DELETED_GRADES_MAX` grades (each its
 * code and grader id), and totals. Never a name, a comment, an amount or
 * anything else from those rows.
 */
export function deletedSubmissionRowsAuditData(rows: readonly DeletedSubmissionRows[]) {
  const sum = (pick: (row: DeletedSubmissionRows) => number) =>
    rows.reduce((total, row) => total + pick(row), 0);
  return {
    grades: rows
      .flatMap(row => row.grades)
      .slice(0, DELETED_GRADES_MAX)
      .map(grade => ({
        emoji: auditLabel(grade.emoji, GRADE_CODE_MAX),
        grader_id: grade.grader_id,
      })),
    grades_count: sum(row => row._count.grades ?? row.grades.length),
    graders_count: sum(row => row._count.graders),
    regrade_requests_count: sum(row => row._count.regrade_requests),
    token_transactions_count: sum(row => row._count.token_transactions),
    analytics_snapshot_count: sum(row => (row.analytics_snapshot ? 1 : 0)),
    submission_feedback_count: sum(row => (row.feedback ? 1 : 0)),
  };
}

/** A submission as `deleteForDeletedIssue` reads it under the lock. */
interface DeletedSubmissionSnapshot extends DeletedSubmissionRows {
  git_repo_id: string;
  assignment_id: string;
  status: string;
  closed_at: Date | null;
}

/**
 * The data of a deleted submission's row: which submission went, its state,
 * the grades the delete removed with it (each grade's code and grader id, at
 * most `DELETED_GRADES_MAX`, and their count), and how many of its other rows
 * the delete removed with it (grader assignments, regrade requests, token
 * transactions, the analytics snapshot, the feedback text). Never a name, a comment, an amount or
 * anything else from those rows.
 */
export function submissionDeletedAuditData(row: DeletedSubmissionSnapshot, sender?: unknown) {
  const login = auditSender(sender);
  return {
    event: 'issue_deleted',
    git_repo_id: row.git_repo_id,
    assignment_id: row.assignment_id,
    status: row.status,
    closed_at: row.closed_at ? row.closed_at.toISOString() : null,
    ...deletedSubmissionRowsAuditData([row]),
    ...(login ? { sender: login } : {}),
  };
}

/**
 * Delete one submission (a person's delete: `HelperService.deleteSubmission`)
 * and answer what it took with it (`deletedSubmissionRowsAuditData`), read
 * under the row's lock in the delete's own transaction, as
 * `deleteForDeletedIssue` reads it. Fails as `deleteById` does (a submission
 * already gone throws).
 */
export const deleteWithSnapshot = async (id: string) => {
  const scopes = await scopesBeforeDelete([id]);
  const { deleted, snapshot } = await getPrisma().$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM git_repo_assignments WHERE id = ${id} FOR UPDATE`;
    const snapshot = await tx.gitRepoAssignment.findUnique({
      where: { id },
      select: DELETED_SUBMISSION_SELECT,
    });
    const deleted = await deleteById(id, tx);
    return { deleted, snapshot };
  }, SUBMISSION_DELETE_TX);
  await queueScopes(scopes);
  return { deleted, removed: deletedSubmissionRowsAuditData(snapshot ? [snapshot] : []) };
};

/**
 * Delete the submission of an issue that was deleted on the provider (the
 * `issues.deleted` webhook), and record it as one system row
 * (GIT_REPO_ASSIGNMENT / DELETE) in its classroom once the delete has
 * committed. The row is locked first and read in the same transaction as the
 * delete, so the row describes exactly what the delete removed. Answers what
 * `deleteById` answers, and fails as it does (a submission already gone
 * throws, and records nothing).
 */
export const deleteForDeletedIssue = async (id: string, system: SubmissionSystemSource) => {
  const scopes = await scopesBeforeDelete([id]);
  // FOR UPDATE, the lock the DELETE takes anyway: it waits for every open
  // insert that references the row, so the snapshot counts what goes with it.
  const { deleted, snapshot } = await getPrisma().$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM git_repo_assignments WHERE id = ${id} FOR UPDATE`;
    const snapshot = await tx.gitRepoAssignment.findUnique({
      where: { id },
      select: {
        git_repo_id: true,
        assignment_id: true,
        status: true,
        closed_at: true,
        git_repo: { select: { classroom_id: true } },
        // Every row the schema deletes with the submission (onDelete: Cascade).
        ...DELETED_SUBMISSION_SELECT,
      },
    });
    const deleted = await deleteById(id, tx);
    return { deleted, snapshot };
  }, SUBMISSION_WEBHOOK_TX);
  if (snapshot) {
    await recordSystem({
      classroomId: snapshot.git_repo.classroom_id,
      action: 'DELETE',
      resourceType: 'GIT_REPO_ASSIGNMENT',
      resourceId: id,
      source: system.source,
      data: submissionDeletedAuditData(snapshot, system.sender),
    });
  }
  await queueScopes(scopes);
  return deleted;
};

/**
 * Get grading progress for a classroom
 * @param {string} classroomSlug - Classroom slug
 * @returns {Promise<number>} - Percentage graded
 */
export const getGradingProgress = async (classroomSlug: string) => {
  let totalNum = await getPrisma().gitRepoAssignment.count({
    where: {
      git_repo: {
        classroom: { slug: classroomSlug },
        // Real students only (no removed or test students).
        ...onRosterOf({ classroom: { slug: classroomSlug } }, { realOnly: true }),
      },
      assignment: { is_extra_credit: false },
    },
  });

  // Count submitted extra credit
  const numExtraCredit = await getPrisma().gitRepoAssignment.count({
    where: {
      status: 'CLOSED',
      git_repo: {
        classroom: { slug: classroomSlug },
        // Real students only (no removed or test students).
        ...onRosterOf({ classroom: { slug: classroomSlug } }, { realOnly: true }),
      },
      assignment: { is_extra_credit: true },
    },
  });

  totalNum += numExtraCredit;

  let numUngraded = await getPrisma().gitRepoAssignment.count({
    where: {
      git_repo: {
        classroom: { slug: classroomSlug },
        // Real students only (no removed or test students).
        ...onRosterOf({ classroom: { slug: classroomSlug } }, { realOnly: true }),
      },
      assignment: { is_extra_credit: false },
      grades: { none: {} },
    },
  });

  // Count ungraded extra credit
  const numExtraCreditUngraded = await getPrisma().gitRepoAssignment.count({
    where: {
      status: 'CLOSED',
      git_repo: {
        classroom: { slug: classroomSlug },
        // Real students only (no removed or test students).
        ...onRosterOf({ classroom: { slug: classroomSlug } }, { realOnly: true }),
      },
      assignment: { is_extra_credit: true },
      grades: { none: {} },
    },
  });

  numUngraded += numExtraCreditUngraded;

  if (totalNum === 0) return 0;

  return parseFloat((((totalNum - numUngraded) / totalNum) * 100).toFixed(1));
};

/**
 * Get completion progress for a classroom
 * @param {string} classroomSlug - Classroom slug
 * @returns {Promise<number>} - Percentage completed
 */
export const getCompletionProgress = async (classroomSlug: string) => {
  const totalNum = await getPrisma().gitRepoAssignment.count({
    where: {
      git_repo: {
        classroom: { slug: classroomSlug },
        // Real students only (no removed or test students).
        ...onRosterOf({ classroom: { slug: classroomSlug } }, { realOnly: true }),
      },
      assignment: { is_extra_credit: false },
    },
  });

  const numCompleted = await getPrisma().gitRepoAssignment.count({
    where: {
      status: 'CLOSED',
      git_repo: {
        classroom: { slug: classroomSlug },
        // Real students only (no removed or test students).
        ...onRosterOf({ classroom: { slug: classroomSlug } }, { realOnly: true }),
      },
      assignment: { is_extra_credit: false },
    },
  });

  if (totalNum === 0) return 0;

  return parseFloat(((numCompleted / totalNum) * 100).toFixed(1));
};

interface CountedLateRow {
  closed_at: Date | null;
  is_late_override: boolean;
  assignment: { student_deadline: Date | null } | null;
  token_transactions: { hours_purchased: number | null }[];
}

/**
 * Whether the staff dashboards count a submission as late: turned in after
 * the deadline plus the extension hours the student bought (the rule of the
 * `is_late` computed field), or carrying a late exemption, since an exempted
 * submission was still late. A row with nothing turned in is missing, not late.
 */
export const isCountedLate = (row: CountedLateRow) =>
  row.closed_at !== null && (row.is_late_override || isPastDeadlineIgnoringOverride(row));

/**
 * Count a classroom's submissions and the late ones among them (see
 * `isCountedLate`).
 * @param {string} classroomSlug - Classroom slug
 * @returns {Promise<{ total: number, late: number }>}
 */
export const getLateCount = async (classroomSlug: string) => {
  const repoAssignments = await getPrisma().gitRepoAssignment.findMany({
    where: {
      // Removed students left out, as the submission lists do (#927).
      git_repo: {
        classroom: { slug: classroomSlug },
        // Real students only: the test student is no late submission.
        ...onRosterOf({ classroom: { slug: classroomSlug } }, { realOnly: true }),
      },
    },
    select: {
      closed_at: true,
      is_late_override: true,
      assignment: { select: { student_deadline: true } },
      // Every row, refunds included: a REFUND carries negative hours.
      token_transactions: { select: { hours_purchased: true } },
    },
  });
  return {
    total: repoAssignments.length,
    late: repoAssignments.filter(isCountedLate).length,
  };
};

/**
 * Get late submission percentage for a classroom
 * @param {string} classroomSlug - Classroom slug
 * @returns {Promise<number>} - Percentage late
 */
export const getLatePercentage = async (classroomSlug: string) =>
  latePercentage(await getLateCount(classroomSlug));

/**
 * The late share of a `getLateCount` result as a whole percentage, for a
 * caller that already holds the counts and should not read them again.
 */
export const latePercentage = ({ total, late }: { total: number; late: number }) => {
  if (total === 0) return 0;
  return parseFloat(((late / total) * 100).toFixed(0));
};

/**
 * Find recently closed GitRepoAssignments
 * @param {string} classroomSlug - Classroom slug
 * @param {Date} startDate - Start of date range
 * @param {Date} endDate - End of date range
 * @returns {Promise<Object[]>}
 */
export const findRecentlyClosed = async (classroomSlug: string, startDate: Date, endDate: Date) => {
  return getPrisma().gitRepoAssignment.findMany({
    where: {
      git_repo: { classroom: { slug: classroomSlug } },
      status: 'CLOSED',
      closed_at: {
        gte: startDate,
        lte: endDate,
      },
    },
    include: {
      grades: true,
    },
  });
};

/**
 * Close a GitRepoAssignment (mark as submitted)
 * @param {string} id - UUID of the GitRepoAssignment
 * @returns {Promise<Object>}
 */
export const close = async (id: string) => {
  const row = await getPrisma().gitRepoAssignment.update({
    where: { id },
    data: {
      status: 'CLOSED',
      closed_at: new Date(),
    },
  });
  await queueSubmissionSync(id);
  return row;
};

/**
 * Reopen a GitRepoAssignment
 * @param {string} id - UUID of the GitRepoAssignment
 * @returns {Promise<Object>}
 */
export const reopen = async (id: string) => {
  const row = await getPrisma().gitRepoAssignment.update({
    where: { id },
    data: {
      status: 'OPEN',
      closed_at: null,
    },
  });
  await queueSubmissionSync(id);
  return row;
};

/**
 * Override late status
 * @param {string} id - UUID of the GitRepoAssignment
 * @param {boolean} override - Whether to override
 * @returns {Promise<Object>}
 */
export const setLateOverride = async (id: string, override: boolean) => {
  const row = await getPrisma().gitRepoAssignment.update({
    where: { id },
    data: { is_late_override: override },
  });
  await queueSubmissionSync(id);
  return row;
};

/**
 * Find all GitRepoAssignments for a specific student in a classroom
 * @param {string} studentId - UUID of the student
 * @param {string} classroomSlug - Slug of the classroom
 * @returns {Promise<Object[]>}
 */
export const findAllForStudent = async (studentId: string, classroomSlug: string) => {
  return withLogins(
    await getPrisma().gitRepoAssignment.findMany({
      where: {
        git_repo: {
          student_id: studentId,
          classroom: { slug: classroomSlug },
        },
      },
      include: {
        token_transactions: true,
        git_repo: {
          include: {
            student: { select: USER_STAFF_VIEW_SELECT },
            repository: true,
          },
        },
        assignment: true,
        graders: {
          include: {
            grader: { select: USER_PUBLIC_SELECT },
          },
        },
        grades: {
          include: {
            grader: { select: USER_PUBLIC_SELECT },
            token_transaction: true,
          },
        },
      },
      orderBy: {
        assignment: {
          student_deadline: 'desc',
        },
      },
    })
  );
};

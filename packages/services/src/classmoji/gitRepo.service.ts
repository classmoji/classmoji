import getPrisma, {
  GIT_IDENTITY,
  USER_PUBLIC_SELECT,
  USER_STAFF_VIEW_SELECT,
} from '@classmoji/database';
import { displayUsername, sortNaturallyBy, withLogins } from '@classmoji/utils';
import type { GitProvider, Prisma } from '@classmoji/database/client';
import {
  DELETED_SUBMISSION_SELECT,
  SUBMISSION_DELETE_TX,
  deletedSubmissionRowsAuditData,
} from './gitRepoAssignment.service.ts';
import { isScopedId } from './scopedId.ts';

interface RepositoryCreatePayload {
  repositoryId: string;
  classroom: { id: string; git_organization: { provider: GitProvider | string } };
  repoName: string;
  student?: { id: string } | null;
  team?: { id: string } | null;
  providerId: string;
}

/**
 * A repo on the git provider that this student or team may not claim: its row
 * belongs to another classroom, repository, student or team, or it was already
 * there with no row. Matched by `code` where the class is not imported
 * (packages/tasks).
 */
export class GitRepoOwnerConflictError extends Error {
  readonly code = 'GIT_REPO_OWNER_CONFLICT';
  constructor(readonly repoName: string) {
    super(`${repoName} is not this student's or team's repo in Classmoji`);
    this.name = 'GitRepoOwnerConflictError';
  }
}

type GitRepoOwner = Pick<
  Prisma.GitRepoUncheckedCreateInput,
  'classroom_id' | 'repository_id' | 'student_id' | 'team_id'
>;

const ownerOf = ({ classroom, repositoryId, student, team }: RepositoryCreatePayload) => ({
  classroom_id: classroom.id,
  repository_id: repositoryId,
  student_id: student?.id ?? null,
  team_id: team?.id ?? null,
});

const isSameOwner = (row: GitRepoOwner, owner: GitRepoOwner): boolean =>
  row.classroom_id === owner.classroom_id &&
  row.repository_id === owner.repository_id &&
  (row.student_id ?? null) === (owner.student_id ?? null) &&
  (row.team_id ?? null) === (owner.team_id ?? null);

const findByProviderId = ({ classroom, providerId }: RepositoryCreatePayload) =>
  getPrisma().gitRepo.findUnique({
    where: {
      provider_provider_id: {
        provider: classroom.git_organization.provider as GitProvider,
        provider_id: providerId,
      },
    },
  });

/**
 * Claims a repo on the git provider for this student or team, before anything
 * is pushed to it or shared from it: the row is written (or found) here, and
 * only a claimed repo is set up.
 *
 * - A repo this run just created (`createdNow`) gets its row.
 * - A repo that was already there is this owner's only if its row already
 *   is: a retry, or a re-run, which gets that row back (its name healed).
 * - Anything else is refused (GitRepoOwnerConflictError) and left as it is:
 *   a row of another classroom, repository, student or team is never moved,
 *   and a repo with no row (another class's run part-way, or one Classmoji
 *   did not make) is never adopted.
 */
export const claim = async (
  payload: RepositoryCreatePayload,
  { createdNow }: { createdNow: boolean }
) => {
  const { repoName, providerId } = payload;
  const provider = payload.classroom.git_organization.provider as GitProvider;
  const owner = ownerOf(payload);

  const existing = await findByProviderId(payload);
  if (existing) {
    if (!isSameOwner(existing, owner)) throw new GitRepoOwnerConflictError(repoName);
    if (existing.name === repoName) return existing;
    return getPrisma().gitRepo.update({ where: { id: existing.id }, data: { name: repoName } });
  }
  if (!createdNow) throw new GitRepoOwnerConflictError(repoName);

  try {
    return await getPrisma().gitRepo.create({
      data: { ...owner, name: repoName, provider, provider_id: providerId },
    });
  } catch (error: unknown) {
    // Another run saved this repo between the read and the insert: the same
    // rule decides on the row it saved.
    if ((error as { code?: unknown })?.code !== 'P2002') throw error;
    const saved = await findByProviderId(payload);
    if (!saved) throw error;
    if (!isSameOwner(saved, owner)) throw new GitRepoOwnerConflictError(repoName);
    return saved;
  }
};

/**
 * Marks a claimed repo ready (`setup_finished_at`, `isRepoSetUp`) once its
 * creating run has finished everything the student needs. Only while unset,
 * so a retry or a re-run never moves the time. Returns whether this call set it.
 */
export const markSetupFinished = async (gitRepoId: string): Promise<boolean> => {
  const { count } = await getPrisma().gitRepo.updateMany({
    where: { id: gitRepoId, setup_finished_at: null },
    data: { setup_finished_at: new Date() },
  });
  return count > 0;
};

/**
 * Note a push the provider reported for this repo. Never moves backwards, so
 * a late-delivered older webhook cannot hide a newer push.
 */
export const recordPushTime = async (gitRepoId: string, pushedAt: Date) => {
  return getPrisma().gitRepo.updateMany({
    where: { id: gitRepoId, OR: [{ last_push_at: null }, { last_push_at: { lt: pushedAt } }] },
    data: { last_push_at: pushedAt },
  });
};

/**
 * Repos whose submissions count for staff: every team repo, and an individual
 * repo only while its student holds a STUDENT membership in the classroom.
 * Removing a student deletes that membership but leaves their repos and
 * submission rows in place, so without this a removed student kept showing in
 * submission lists and counts and was handed a grader by bulk assignment
 * (#927). Their rows are kept, not deleted: re-adding the student brings them
 * back. Any STUDENT membership counts, accepted or not, as on the gradebook and
 * the dashboard: it is about whose work is graded, not who is counted as a
 * viewer (that is `currentMembers`, classroomStudents.ts).
 *
 * `classroom` names the classroom as the caller's query does (by id or slug).
 */
export const onRosterOf = (
  classroom: { classroom_id: string } | { classroom: { slug: string } },
  { realOnly = false }: { realOnly?: boolean } = {}
): Prisma.GitRepoWhereInput => ({
  OR: [
    { student_id: null },
    {
      student: {
        classroom_memberships: {
          some: { ...classroom, role: 'STUDENT', ...(realOnly ? { is_test_student: false } : {}) },
        },
      },
    },
  ],
});

/** A classroom's repos, removed students' left out (onRosterOf). */
export const onRosterRepoWhere = (classroomId: string): Prisma.GitRepoWhereInput => ({
  classroom_id: classroomId,
  ...onRosterOf({ classroom_id: classroomId }),
});

/**
 * A classroom's repos of REAL students: removed students and the class
 * creator's test student ("Student view") left out. For stats, counts, grading
 * queues and random grader assignment; submission lists and the gradebook keep
 * the test student (onRosterRepoWhere).
 */
export const realRosterRepoWhere = (classroomId: string): Prisma.GitRepoWhereInput => ({
  classroom_id: classroomId,
  ...onRosterOf({ classroom_id: classroomId }, { realOnly: true }),
});

/**
 * Every repo of a repository in a classroom. Sync, creation and release need
 * them all; the grading page passes `onRosterOnly` to leave removed students
 * out, as list_submissions does.
 */
export const findByRepository = async (
  classroomSlug: string,
  repositoryId: string,
  { onRosterOnly = false }: { onRosterOnly?: boolean } = {}
) => {
  const repos = await getPrisma().gitRepo.findMany({
    where: {
      classroom: { slug: classroomSlug },
      repository_id: repositoryId,
      ...(onRosterOnly ? onRosterOf({ classroom: { slug: classroomSlug } }) : {}),
    },
    // Staff-facing: students and team members with the contact columns staff
    // may read, graders as anyone sees them.
    include: {
      student: { select: USER_STAFF_VIEW_SELECT },
      // Members ride along so a team row can name who is on it.
      team: {
        include: { memberships: { include: { user: { select: USER_STAFF_VIEW_SELECT } } } },
      },
      repository: true,
      assignments: {
        include: {
          token_transactions: true,
          assignment: true,
          // Latest commit seen per submission row; the page shows the newest
          // across the repo as "last push".
          analytics_snapshot: {
            select: { total_commits: true, last_commit_at: true, fetched_at: true, commits: true },
          },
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
        },
      },
    },
  });

  // Sorted in JS, not the query: Postgres would put `group-a10` above
  // `group-a2`. Keyed on the column the reader scans — team for GROUP, student
  // for INDIVIDUAL.
  return withLogins(
    repos.sort(
      sortNaturallyBy(
        repo => repo.team?.name ?? repo.student?.name ?? displayUsername(repo.student) ?? repo.name
      )
    )
  );
};

/**
 * The name each student or team holds a repo under, for a repository in a
 * classroom: a re-run creates under the stored name (it may be the
 * class-specific one), never a second repo under the usual one.
 */
export const storedNames = (classroomId: string, repositoryId: string) =>
  getPrisma().gitRepo.findMany({
    where: { classroom_id: classroomId, repository_id: repositoryId },
    select: { name: true, student_id: true, team_id: true },
  });

export const findMany = async (query: Prisma.GitRepoWhereInput) => {
  return withLogins(
    await getPrisma().gitRepo.findMany({
      where: query,
      include: {
        repository: true,
        student: { select: USER_STAFF_VIEW_SELECT },
        assignments: {
          include: {
            assignment: true,
            token_transactions: true,
            grades: {
              include: {
                token_transaction: true,
              },
            },
            graders: {
              include: {
                grader: { select: USER_PUBLIC_SELECT },
              },
            },
          },
        },
      },
    })
  );
};

export const findByName = async (classroomSlug: string, repoName: string) => {
  return getPrisma().gitRepo.findFirst({
    where: {
      classroom: { slug: classroomSlug },
      name: repoName,
    },
  });
};

export const find = async (query: Prisma.GitRepoWhereInput) => {
  return getPrisma().gitRepo.findFirst({
    where: {
      ...query,
    },
  });
};

/**
 * The git repo a student works in for one Repository: their own repo for an
 * individual Repository, or their team's repo for a group one (those rows have
 * a team_id and no student_id).
 */
export const findByStudent = async (repositoryId: string, userId: string) => {
  return withLogins(
    await getPrisma().gitRepo.findFirst({
      where: {
        repository_id: repositoryId,
        OR: [{ student_id: userId }, { team: { memberships: { some: { user_id: userId } } } }],
      },
      orderBy: { created_at: 'asc' },
      include: {
        repository: true,
        student: { include: GIT_IDENTITY },
        classroom: true,
      },
    })
  );
};

/**
 * A student's own repositories in a classroom: their individual repos and their
 * teams' repos, for published repositories only. Listed whether or not an
 * assignment uses them, so a repository handed out without one is still
 * somewhere a student can find it; listed only once set up (`isRepoSetUp`),
 * so a link never leads to a repo they cannot open yet.
 */
export const findForStudent = async (classroomId: string, userId: string) =>
  getPrisma().gitRepo.findMany({
    where: {
      classroom_id: classroomId,
      repository: { is_published: true },
      setup_finished_at: { not: null },
      OR: [{ student_id: userId }, { team: { memberships: { some: { user_id: userId } } } }],
    },
    select: {
      id: true,
      name: true,
      last_push_at: true,
      created_at: true,
      repository: { select: { id: true, title: true, type: true, created_at: true } },
      team: { select: { name: true } },
    },
    orderBy: { created_at: 'desc' },
  });

export const deleteById = async (repoId: string) => {
  return getPrisma().gitRepo.delete({
    where: {
      id: repoId,
    },
  });
};

/**
 * How many student and team repos one Repository has in a classroom: the repos
 * the autograde dispatch commits its workflow to, or with `withoutProject` the
 * ones the project-board backfill makes a board for (the same filters their
 * runs use), for the audit row of the dispatch. 0 when an id is not usable.
 */
export const countForRepository = async (
  classroomId: string,
  repositoryId: string,
  { withoutProject = false }: { withoutProject?: boolean } = {}
) => {
  if (!isScopedId(classroomId) || !isScopedId(repositoryId)) return 0;
  return getPrisma().gitRepo.count({
    where: {
      classroom_id: classroomId,
      repository_id: repositoryId,
      ...(withoutProject ? { project_id: null } : {}),
    },
  });
};

/**
 * How many of a classroom's git repos are on `provider`: the student and team
 * projects the Gitlab webhook repair checks, for the audit row of a repair. 0
 * when the id is not usable.
 */
export const countInClassroom = async (classroomId: string, provider: 'GITHUB' | 'GITLAB') => {
  if (!isScopedId(classroomId)) return 0;
  return getPrisma().gitRepo.count({ where: { classroom_id: classroomId, provider } });
};

/**
 * Find one git repo of a classroom, optionally narrowed to one Repository.
 *
 * Returns null — without querying — when an id is not a non-empty string.
 * Prisma drops an `undefined` value from a `where` rather than rejecting it, and
 * an id field also accepts a filter object, so an unchecked value would turn
 * this into "any git repo in the classroom".
 */
export const findByIdInClassroom = async (
  id: unknown,
  classroomId: string,
  options: { repositoryId?: string } = {}
) => {
  if (!isScopedId(id) || !isScopedId(classroomId)) return null;
  if (options.repositoryId !== undefined && !isScopedId(options.repositoryId)) return null;

  return getPrisma().gitRepo.findFirst({
    where: {
      id,
      classroom_id: classroomId,
      ...(options.repositoryId ? { repository_id: options.repositoryId } : {}),
    },
  });
};

/**
 * Delete one git repo row of a classroom.
 *
 * The classroom id is part of the write itself (`deleteMany` accepts the
 * non-unique pair), so the row is only removed when it belongs to that
 * classroom. `id` is the primary key, so anything other than one deleted row
 * means it did not, and nothing was written — which throws rather than passing
 * as a silent no-op. Deleting the row cascades to its submissions and grades.
 */
export const deleteInClassroom = async (id: string, classroomId: string) => {
  if (!isScopedId(id)) throw new Error('Invalid git repo id');
  if (!isScopedId(classroomId)) throw new Error('Invalid classroom id');

  const { count } = await getPrisma().gitRepo.deleteMany({
    where: { id, classroom_id: classroomId },
  });
  if (count !== 1) throw new Error('Git repo not found in classroom');
  return { id };
};

/**
 * `deleteInClassroom`, answering what the delete took with it: how many
 * submissions, and their grades and other rows as
 * `deletedSubmissionRowsAuditData` totals them (at most `DELETED_GRADES_MAX`
 * grades listed). Read in the delete's own transaction, under the repository
 * row's lock and then its submissions' (in id order), so the totals are what
 * went. Throws as `deleteInClassroom` does for an id of another classroom.
 * The transaction may run as long as a repository with many submissions takes
 * to delete (`SUBMISSION_DELETE_TX`).
 */
export const deleteInClassroomWithSnapshot = async (id: string, classroomId: string) => {
  if (!isScopedId(id)) throw new Error('Invalid git repo id');
  if (!isScopedId(classroomId)) throw new Error('Invalid classroom id');

  return getPrisma().$transaction(async tx => {
    const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM git_repos WHERE id = ${id} AND classroom_id = ${classroomId} FOR UPDATE`;
    if (locked.length !== 1) throw new Error('Git repo not found in classroom');
    await tx.$queryRaw`
        SELECT id FROM git_repo_assignments WHERE git_repo_id = ${id} ORDER BY id FOR UPDATE`;
    const submissions = await tx.gitRepoAssignment.findMany({
      where: { git_repo_id: id },
      orderBy: { id: 'asc' },
      select: DELETED_SUBMISSION_SELECT,
    });
    const { count } = await tx.gitRepo.deleteMany({ where: { id, classroom_id: classroomId } });
    if (count !== 1) throw new Error('Git repo not found in classroom');
    return {
      id,
      removed: {
        submissions_count: submissions.length,
        ...deletedSubmissionRowsAuditData(submissions),
      },
    };
  }, SUBMISSION_DELETE_TX);
};

export const update = async (repoId: string, data: Prisma.GitRepoUpdateInput) => {
  return getPrisma().gitRepo.update({
    where: {
      id: repoId,
    },
    data,
  });
};

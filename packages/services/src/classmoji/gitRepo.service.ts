import getPrisma, {
  GIT_IDENTITY,
  USER_PUBLIC_SELECT,
  USER_STAFF_VIEW_SELECT,
} from '@classmoji/database';
import { displayUsername, sortNaturallyBy, withLogins } from '@classmoji/utils';
import type { GitProvider, Prisma } from '@classmoji/database/client';

interface RepositoryCreatePayload {
  repositoryId: string;
  classroom: { id: string; git_organization: { provider: GitProvider | string } };
  repoName: string;
  student?: { id: string } | null;
  team?: { id: string } | null;
  providerId: string;
}

export const create = async (payload: RepositoryCreatePayload) => {
  const { repositoryId, classroom, repoName, student, team, providerId } = payload;
  const provider = classroom.git_organization.provider as GitProvider;

  // Upsert (not create) keyed on the @@unique([provider, provider_id]) constraint so
  // re-runs heal the row instead of crashing. The GitHub side of repo creation is already
  // idempotent (existing repos are detected and reused / Sync routes them back through), so
  // a repo can exist before this row does — e.g. a retry, a Sync, or a run cancelled after
  // the repo was created but before this insert. A plain create() collides in those cases
  // with "Unique constraint failed on the fields: (provider, provider_id)".
  const mutableFields = {
    name: repoName,
    classroom_id: classroom.id,
    repository_id: repositoryId,
    team_id: team?.id ?? null,
    student_id: student?.id ?? null,
  };

  return getPrisma().gitRepo.upsert({
    where: { provider_provider_id: { provider, provider_id: providerId } },
    create: { ...mutableFields, provider, provider_id: providerId },
    update: mutableFields,
  });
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

export const findByRepository = async (classroomSlug: string, repositoryId: string) => {
  const repos = await getPrisma().gitRepo.findMany({
    where: {
      classroom: { slug: classroomSlug },
      repository_id: repositoryId,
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
 * somewhere a student can find it.
 */
export const findForStudent = async (classroomId: string, userId: string) =>
  getPrisma().gitRepo.findMany({
    where: {
      classroom_id: classroomId,
      repository: { is_published: true },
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

/** A usable id for a scoped `where`: a non-empty string, nothing else. */
const isScopedId = (value: unknown): value is string => typeof value === 'string' && value !== '';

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

export const update = async (repoId: string, data: Prisma.GitRepoUpdateInput) => {
  return getPrisma().gitRepo.update({
    where: {
      id: repoId,
    },
    data,
  });
};

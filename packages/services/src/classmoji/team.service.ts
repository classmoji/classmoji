import getPrisma, {
  GIT_IDENTITY,
  USER_STAFF_VIEW_SELECT,
  gitAccountFilter,
} from '@classmoji/database';
import { sortNaturallyBy, withLogins } from '@classmoji/utils';
import type { GitProvider, Prisma } from '@classmoji/database/client';
import { recordForActor, type AuditActor } from './audit.service.ts';
import { SET_UP_REPO_WHERE } from './gitRepo.service.ts';
import { findClassroomGitScope } from './classroomGitProvider.ts';
import { queueScopes, queueTeamSync, teamScopes } from './ltiGradeQueue.ts';

interface TeamCreatePayload {
  providerId?: string | number | null;
  provider?: GitProvider | null;
  name: string;
  slug: string;
  /**
   * Whether students who are not members can see the team. Defaults to false,
   * matching the schema default. This used to be derived from a `privacy`
   * string that every caller hard-coded to 'closed', so the visibility choice
   * offered in the UI never reached the database.
   */
  isVisible?: boolean;
  classroomId: string;
  /**
   * Tags to attach, written in the same create as the team row. Ids must
   * already be checked against the classroom; an unknown id fails the whole
   * create.
   */
  tagIds?: string[];
}

interface TeamCreateWithMembershipAndTagPayload {
  name: string;
  slug: string;
  classroomId: string;
  providerId: string | number;
  userId: string;
  tagId: string;
  /** The team's provider; GitLab teams are subgroups. Default Github. */
  provider?: 'GITHUB' | 'GITLAB';
  /** Its Github team took the class-specific name (recorded as `class_specific_name`). */
  classSpecificName?: boolean;
}

/**
 * Create a team row. The tags are a nested write, so Prisma inserts the row and
 * its TeamTag rows in one transaction: either all of them exist or none do.
 */
export const create = async (payload: TeamCreatePayload) => {
  const { providerId, provider, name, slug, isVisible = false, classroomId, tagIds = [] } = payload;
  const data: Prisma.TeamUncheckedCreateInput = {
    provider_id: providerId ? String(providerId) : null,
    provider: provider || null,
    name: name,
    slug: slug,
    classroom_id: classroomId,
    is_visible: isVisible,
    tags: { create: tagIds.map(tag_id => ({ tag_id })) },
  };
  return getPrisma().team.create({ data });
};

export const deleteBySlug = async (classroomId: string, slug: string) => {
  const where = { classroom_id_slug: { slug, classroom_id: classroomId } };
  // The team's repos and hand-ins, with their grades, go with it (cascades).
  // Read before: the members' scores, so the LMS gets what they are after, and
  // the hand-ins' stored files, deleted best effort as an assignment delete does.
  const { handInObjectKeysForTeam, deleteHandInObjects } =
    await import('./assignmentSubmission.service.ts');
  const scopes = await teamScopes({ slug, classroom_id: classroomId });
  const keys = await handInObjectKeysForTeam(classroomId, slug);
  const deleted = await getPrisma().team.delete({ where });
  await deleteHandInObjects(keys);
  await queueScopes(scopes);
  return deleted;
};

export const findByClassroomId = async (classroomId: string) => {
  const teams = await getPrisma().team.findMany({
    where: {
      classroom_id: classroomId,
    },
    include: {
      tags: {
        include: {
          // A tag that names a team set carries it (TeamSet.tag_id).
          tag: { include: { team_sets: { select: { name: true } } } },
        },
      },
      // Staff-facing: members with the contact columns staff may read.
      memberships: {
        include: {
          user: { select: USER_STAFF_VIEW_SELECT },
        },
      },
      // Whether set-up finished, so a student-facing reader can leave out a
      // repo still being set up (`isRepoSetUp`); staff see every one.
      git_repos: { select: { name: true, setup_finished_at: true } },
    },
  });

  // Same human order as the repository tables, so a team sits in the same place
  // on both screens.
  return withLogins(teams.sort(sortNaturallyBy(team => team.name)));
};

/**
 * The ids of a classroom's teams that cannot own a repository: teams with
 * members, none of whom has a git account on the classroom's provider (on a
 * self-managed Gitlab, on its server). Such a team is made only of learners an
 * LMS launch enrolled: its repository would be shared with nobody, so the
 * repository tasks (repo creation, the release job, Sync) pass it over. A team
 * with no members still gets its repository, made ready for the members to
 * come, as before. One query, whatever the size of the class.
 */
export const findTeamIdsWithoutGitMember = async (classroomId: string): Promise<Set<string>> => {
  const scope = await findClassroomGitScope(classroomId);
  const account = { ...gitAccountFilter(scope), username: { not: null } };
  const teams = await getPrisma().team.findMany({
    where: {
      classroom_id: classroomId,
      memberships: { some: {}, none: { user: { accounts: { some: account } } } },
    },
    select: { id: true },
  });
  return new Set(teams.map(team => team.id));
};

/**
 * A classroom's teams with their members' user ids only, in the same human
 * order as `findByClassroomId`: the gradebook's Teams view.
 */
export const findMemberIdsByClassroomId = async (classroomId: string) => {
  const teams = await getPrisma().team.findMany({
    where: { classroom_id: classroomId },
    select: { id: true, name: true, memberships: { select: { user_id: true } } },
  });
  return teams.sort(sortNaturallyBy(team => team.name)).map(team => ({
    id: team.id,
    name: team.name,
    member_ids: team.memberships.map(m => m.user_id),
  }));
};

export const findBySlugAndClassroomId = async (slug: string, classroomId: string) => {
  return withLogins(
    await getPrisma().team.findUnique({
      where: {
        classroom_id_slug: {
          slug: slug,
          classroom_id: classroomId,
        },
      },
      include: {
        tags: {
          include: {
            tag: true,
          },
        },
        memberships: {
          include: {
            user: { select: USER_STAFF_VIEW_SELECT },
          },
        },
      },
    })
  );
};

export const findById = async (teamId: string) => {
  return getPrisma().team.findUnique({
    where: { id: teamId },
    include: {
      memberships: true,
      tags: true,
    },
  });
};

export const findByIdWithRepositories = async (teamId: string) => {
  return getPrisma().team.findUnique({
    where: { id: teamId },
    include: {
      git_repos: true,
    },
  });
};

interface RepoRename {
  id: string;
  name: string;
}

/** What a rename replaced: the team's name and slug, and the repos whose name changed. */
export interface RenameAndReposResult {
  previousName: string;
  previousSlug: string;
  /** The repos of `repoRenames` whose stored name differed from the new one. */
  changedRepos: RepoRename[];
}

/**
 * Write a team's new name and slug and its repos' new names in one
 * transaction. The team row is locked first (`FOR UPDATE`) and its
 * name and slug read under that lock, as are the repos' names, so what this
 * answers is exactly what the writes replaced, whatever another rename did
 * before it.
 */
export const renameAndRepos = async (payload: {
  teamId: string;
  newName: string;
  newSlug: string;
  repoRenames: RepoRename[];
}): Promise<RenameAndReposResult> => {
  const { teamId, newName, newSlug, repoRenames } = payload;
  return getPrisma().$transaction(async tx => {
    const [locked] = await tx.$queryRaw<Array<{ name: string; slug: string }>>`
      SELECT name, slug FROM teams WHERE id = ${teamId} FOR UPDATE`;
    const previous = repoRenames.length
      ? await tx.gitRepo.findMany({
          where: { id: { in: repoRenames.map(r => r.id) } },
          select: { id: true, name: true },
        })
      : [];
    await tx.team.update({
      where: { id: teamId },
      data: { name: newName, slug: newSlug },
    });
    for (const r of repoRenames) {
      await tx.gitRepo.update({ where: { id: r.id }, data: { name: r.name } });
    }
    const before = new Map(previous.map(repo => [repo.id, repo.name]));
    return {
      previousName: locked?.name ?? newName,
      previousSlug: locked?.slug ?? newSlug,
      changedRepos: repoRenames.filter(r => before.get(r.id) !== r.name),
    };
  });
};

/**
 * The teams of a classroom that carry one of its tags, by name. Read inside
 * the classroom: the team and the tag must both be this classroom's, so a tag
 * of another classroom has no teams here. No tag (null) has no teams.
 */
export const findByTagId = async (classroomId: string, tagId: string | null) => {
  if (tagId === null) return [];
  return withLogins(
    await getPrisma().team.findMany({
      where: {
        classroom_id: classroomId,
        tags: { some: { tag_id: tagId, tag: { classroom_id: classroomId } } },
      },
      include: {
        memberships: {
          include: {
            user: {
              select: { id: true, name: true, image: true, ...GIT_IDENTITY },
            },
          },
        },
      },
      orderBy: { name: 'asc' },
    })
  );
};

/**
 * Every published self-formed group repository of a classroom, oldest first,
 * each with the student's team for it (null when they have none) and whether
 * a team can still be formed. Self-formed teams carry the tag named after the
 * repository's slug, created by the first team formed. This is what tells a
 * student where to form a team, so it must not depend on modules or
 * assignments: a repository can be handed out without either.
 */
export const findSelfFormedForStudent = async (classroomId: string, userId: string) => {
  const prisma = getPrisma();
  const repositories = await prisma.repository.findMany({
    where: {
      classroom_id: classroomId,
      is_published: true,
      type: 'GROUP',
      team_formation_mode: 'SELF_FORMED',
      slug: { not: null },
    },
    select: {
      id: true,
      slug: true,
      title: true,
      team_formation_deadline: true,
      max_team_size: true,
      created_at: true,
    },
    orderBy: { created_at: 'asc' },
  });
  if (repositories.length === 0) return [];

  const slugs = repositories.map(r => r.slug!);
  const teams = withLogins(
    await prisma.team.findMany({
      where: {
        classroom_id: classroomId,
        memberships: { some: { user_id: userId } },
        tags: { some: { tag: { classroom_id: classroomId, name: { in: slugs } } } },
      },
      include: {
        tags: { include: { tag: { select: { name: true } } } },
        git_repos: {
          // Linked only once set up: until then the team has no access to it.
          where: { repository_id: { in: repositories.map(r => r.id) }, ...SET_UP_REPO_WHERE },
          select: { name: true, repository_id: true },
        },
        memberships: {
          include: {
            user: { select: { id: true, name: true, image: true, ...GIT_IDENTITY } },
          },
        },
      },
    })
  );

  const now = new Date();
  return repositories.map(repository => {
    const team = teams.find(t => t.tags.some(tt => tt.tag.name === repository.slug)) ?? null;
    return {
      repository,
      team,
      // The team's copy of this repository, once it has been created.
      gitRepoName: team?.git_repos.find(g => g.repository_id === repository.id)?.name ?? null,
      formationOpen:
        !repository.team_formation_deadline || now <= repository.team_formation_deadline,
    };
  });
};

export const findUserTeamByTag = async (classroomId: string, tagId: string, userId: string) => {
  return withLogins(
    await getPrisma().team.findFirst({
      where: {
        classroom_id: classroomId,
        tags: { some: { tag_id: tagId } },
        memberships: { some: { user_id: userId } },
      },
      include: {
        memberships: {
          include: {
            user: {
              select: { id: true, name: true, image: true, ...GIT_IDENTITY },
            },
          },
        },
      },
    })
  );
};

/**
 * A team a student forms for themselves, with them as its first member and
 * the repository's tag, in one create. Recorded for `actor` after the write:
 * TEAMS / CREATE on the team, in team_create's shape (`team_id`, `slug`,
 * `is_visible`, `tags_added`, `tags_failed`) plus the member, `user_id`, and
 * `class_specific_name: true` under the class-specific Github name.
 * `actor: null`: no row. Called by `teamAdmin.createStudentTeam`, which makes
 * the provider team first.
 */
export const createWithMembershipAndTag = async (
  payload: TeamCreateWithMembershipAndTagPayload,
  actor: AuditActor | null
) => {
  const {
    name,
    slug,
    classroomId,
    providerId,
    userId,
    tagId,
    provider = 'GITHUB',
    classSpecificName = false,
  } = payload;
  const team = await getPrisma().team.create({
    data: {
      name,
      slug,
      classroom_id: classroomId,
      provider,
      provider_id: String(providerId),
      is_visible: true,
      memberships: {
        create: { user_id: userId },
      },
      tags: {
        create: { tag_id: tagId },
      },
    },
  });
  await queueTeamSync(team.id);
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'TEAMS',
    resourceId: team.id,
    action: 'CREATE',
    data: {
      team_id: team.id,
      slug: team.slug,
      is_visible: team.is_visible,
      tags_added: 1,
      tags_failed: 0,
      user_id: userId,
      ...(classSpecificName ? { class_specific_name: true } : {}),
    },
  });
  return { team, audit };
};

/**
 * The teams a student is in within ONE classroom, for the student report:
 * each team's name and slug, the team sets it belongs to (a team set is
 * identified by its tag, `TeamSet.tag_id`; a plain tag is not a set), every
 * member with their git identity, and the team's repositories. Scoped by the
 * classroom id the caller derived, never by a team id from the request: a
 * team in another classroom is never returned.
 */
export const findTeamsForStudentInClassroom = async (classroomId: string, userId: string) => {
  const teams = await getPrisma().team.findMany({
    where: { classroom_id: classroomId, memberships: { some: { user_id: userId } } },
    orderBy: { name: 'asc' },
    select: {
      id: true,
      name: true,
      slug: true,
      tags: {
        where: { tag: { classroom_id: classroomId } },
        select: {
          tag: {
            select: {
              team_sets: { where: { classroom_id: classroomId }, select: { id: true, name: true } },
            },
          },
        },
      },
      memberships: {
        orderBy: { created_at: 'asc' },
        select: { user: { select: { id: true, name: true, ...GIT_IDENTITY } } },
      },
      git_repos: {
        where: { classroom_id: classroomId },
        orderBy: { created_at: 'asc' },
        select: { name: true, repository: { select: { title: true } } },
      },
    },
  });
  return teams.map(team => ({
    id: team.id,
    name: team.name,
    slug: team.slug,
    teamSets: team.tags.flatMap(t => t.tag.team_sets),
    members: team.memberships.map(m => m.user),
    repositories: team.git_repos.map(r => ({ name: r.name, title: r.repository.title })),
  }));
};

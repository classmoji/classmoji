/**
 * Team administration service.
 *
 * Create / delete / rename a classroom team, manage its members and its tags.
 * Shared by the web admin.$class.teams* actions and (later) the MCP team tools
 * so both take one code path — same precedent as roster.service.ts and
 * staff.service.ts.
 *
 * Two rules run through every function here:
 *
 * 1. RESOLVE FIRST. The team is always looked up by (classroom_id, slug|id)
 *    before anything is sent to the git provider. The routes used to hand a
 *    client-supplied slug/teamId straight to GitHub — so an unknown team was
 *    deleted on GitHub before the local delete failed, and a tag could be
 *    attached to a team in another classroom. Resolving first scopes every
 *    mutation to the classroom the caller was authorized for, and it means the
 *    classroom's own `-students` / `-assistants` GitHub teams (which have no
 *    local Team row) can never be reached from here.
 *
 * 2. PARTIAL WORK IS REPORTED, NOT SWALLOWED. Bulk operations (members, tags,
 *    the repo-rename cascade) collect per-item successes and failures and hand
 *    both back; callers must surface `failed`.
 *
 * Authorization is NOT re-checked here. Callers (route auth gates / MCP tool
 * scopes) own that, exactly as in roster.service.ts and staff.service.ts.
 *
 * Every function takes a required `actor` and records what it saved in the
 * database, after the save, in the TEAMS row the MCP team tools wrote before
 * (one row per call, only when something was saved; `actor: null`: no row),
 * and answers `audit`. Provider calls that saved nothing locally write none.
 */
import { queue } from 'async';

import getPrisma, {
  GIT_IDENTITY,
  gitScopeProvider,
  whereGitUsername,
  type GitUsernameScope,
} from '@classmoji/database';
import { withLogin } from '@classmoji/utils';
import { reportError } from '@classmoji/utils/error-report';
import type { GitProvider as GitProviderEnum } from '@classmoji/database/client';

import { getGitProvider } from '../git/index.ts';
import type { GitHubProvider } from '../git/GitHubProvider.ts';
import { sleep } from './sleep.ts';
import { isNativeOrg, repoNamespace, scopeGitlabId, teamsNamespace } from '@classmoji/utils';
import * as classroomService from './classroom.service.ts';
import * as userService from './user.service.ts';
import * as teamService from './team.service.ts';
import * as teamMembershipService from './teamMembership.service.ts';
import * as teamTagService from './teamTag.service.ts';
import {
  NO_SERVICE_AUDIT,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';

/** Throttle between provider calls in the sequential queues (ms). */
const PROVIDER_THROTTLE_MS = 250;

/** Thrown for every caller-fixable failure so routes/tools can map it to a message. */
export class TeamServiceError extends Error {
  code:
    | 'classroom_not_found'
    | 'no_org_configured'
    | 'provider_unsupported'
    | 'team_not_found'
    | 'invalid_name'
    | 'reserved_name'
    | 'name_collision'
    | 'tag_not_found'
    | 'tag_required'
    | 'user_not_found';

  constructor(code: TeamServiceError['code'], message: string) {
    super(message);
    this.name = 'TeamServiceError';
    this.code = code;
  }
}

export interface TeamSummary {
  id: string;
  name: string;
  slug: string;
  isVisible: boolean;
}

/**
 * Closed vocabulary for per-item failures in the bulk operations.
 *
 * The raw provider/database message is logged server-side and never handed
 * back: it carries organization internals, octokit request details and Prisma
 * query text, none of which a caller needs (or should read) to understand that
 * one item of a batch did not go through.
 */
export type TeamFailureReason = 'provider_error' | 'not_found' | 'db_error' | 'invalid';

export interface TagFailure {
  tagId: string;
  error: TeamFailureReason;
}

export interface MemberFailure {
  login: string;
  error: TeamFailureReason;
}

export interface RepoRenameFailure {
  name: string;
  error: TeamFailureReason;
}

export interface CreateTeamResult {
  team: TeamSummary;
  audit: ServiceAudit;
  /** Tag ids attached to the team, written together with its row. */
  tagsAdded: string[];
  /** Requested ids that are not tags of this classroom; they were not attached. */
  tagsFailed: TagFailure[];
}

export interface DeleteTeamResult {
  id: string;
  name: string;
  slug: string;
  /**
   * true only when the caller asked for the provider delete and the team was
   * there to remove; false when GitHub was left alone or the team was already
   * gone there (404 tolerated).
   */
  removedFromProvider: boolean;
  /** How many linked repository records went with the team. */
  reposDeleted: number;
  /** Names of those repositories, capped at MAX_REPORTED_REPO_NAMES. */
  deletedRepoNames: string[];
  audit: ServiceAudit;
}

export interface RenameTeamResult {
  teamId: string;
  newName: string;
  newSlug: string;
  /** New names of the repositories that were successfully renamed. */
  renamedRepos: string[];
  failed: RepoRenameFailure[];
  audit: ServiceAudit;
}

export interface AddTeamMembersResult {
  succeeded: { login: string }[];
  failed: MemberFailure[];
  audit: ServiceAudit;
}

export interface RemoveTeamMemberResult {
  teamId: string;
  login: string;
  /** false when no membership row existed (the removal is idempotent). */
  removed: boolean;
  audit: ServiceAudit;
}

export interface AddTeamTagsResult {
  added: string[];
  failed: TagFailure[];
  audit: ServiceAudit;
}

export interface RemoveTeamTagResult {
  teamTagId: string;
  teamId: string;
  tagId: string;
  audit: ServiceAudit;
}

/** A git provider 404 — the resource genuinely is not there. */
const isProviderNotFound = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404;

/** A Prisma unique-constraint violation (e.g. the tag is already on the team). */
const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';

/**
 * Classify a thrown error into the closed failure vocabulary and log the raw
 * one with context, so the detail stays in the server logs rather than in a
 * response body. A provider 4xx (the provider saying no: not there, not
 * allowed, invalid) is an answer; everything else is also reported. Octokit
 * errors carry a numeric `.status`; Prisma errors carry a string `.code`;
 * anything else falls back to the caller's default.
 */
export const failureReason = (
  context: string,
  error: unknown,
  fallback: TeamFailureReason
): TeamFailureReason => {
  console.error(`[team] ${context}`, error);
  const reason = classifyFailure(error, fallback);
  // The context names logins and slugs, so it stays in the log.
  const status = (error as { status?: unknown } | null)?.status;
  const providerSaidNo = typeof status === 'number' && status >= 400 && status < 500;
  if (!providerSaidNo) {
    reportError(error, {
      surface: 'team.admin',
      tags: { reason, status: typeof status === 'number' ? status : undefined },
    });
  }
  return reason;
};

const classifyFailure = (error: unknown, fallback: TeamFailureReason): TeamFailureReason => {
  if (typeof error === 'object' && error !== null) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number') return status === 404 ? 'not_found' : 'provider_error';
    if (typeof (error as { code?: unknown }).code === 'string') return 'db_error';
  }
  return fallback;
};

const FAILURE_PHRASES: Record<TeamFailureReason, string> = {
  provider_error: 'the git provider rejected the change',
  not_found: 'not found',
  db_error: 'the change could not be saved',
  invalid: 'not valid for this classroom',
};

/**
 * Turn a failure reason into a short phrase for a UI or tool response. Callers
 * render the reason at their own boundary, so the vocabulary stays closed here
 * and the wording stays in one place.
 */
export const describeTeamFailureReason = (reason: TeamFailureReason): string =>
  FAILURE_PHRASES[reason] ?? 'the change could not be completed';

/**
 * The slug GitHub will derive from a team name: lowercased, whitespace runs
 * collapsed to single hyphens. GitHub remains authoritative — it also strips
 * and folds punctuation, which this prediction deliberately does not model.
 * The prediction exists so collisions and reserved names can be caught BEFORE
 * a provider write; every check it feeds is repeated against the slug the
 * provider actually returns.
 */
export const predictTeamSlug = (name: string): string =>
  name.trim().toLowerCase().replace(/\s+/g, '-');

/**
 * Classroom teams are named `{classroom-slug}-students` / `-assistants` (see
 * getTeamNameForClassroom). A user-created team must never land on one of those
 * slugs, or managing it would manage the classroom's own membership team.
 *
 * Exported because the student self-service team form creates teams on its own
 * path and has to apply the same rule.
 */
export const isReservedSlug = (slug: string): boolean =>
  slug.endsWith('-students') || slug.endsWith('-assistants');

/**
 * The slug of a team in a git-less classroom, where no provider derives one:
 * `predictTeamSlug`, then every run of characters other than letters, digits,
 * `_` and `-` folded to one hyphen and the ends trimmed, so the slug is always
 * a single URL path segment (`/teams/:slug/edit`). Empty when the name has no
 * letter or digit at all.
 */
export const nativeTeamSlug = (name: string): string =>
  predictTeamSlug(name)
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');

/** A git-less team's slug, refused when the name yields none or a reserved one. */
const requireNativeSlug = (trimmedName: string): string => {
  const slug = nativeTeamSlug(trimmedName);
  if (!slug) {
    throw new TeamServiceError(
      'invalid_name',
      '[team] a team name needs at least one letter or digit'
    );
  }
  if (isReservedSlug(slug)) {
    throw new TeamServiceError(
      'reserved_name',
      `[team] "${trimmedName}" is reserved for classroom teams`
    );
  }
  return slug;
};

/** How many repository names a delete result lists before it stops. */
const MAX_REPORTED_REPO_NAMES = 20;

/**
 * Undo a provider team that failed the authoritative-slug checks.
 *
 * Best effort: the refusal is reported either way, and a cleanup that itself
 * fails is logged so the stray provider team can be removed by hand.
 */
const rollbackProviderTeam = async (
  gitProvider: { deleteTeam: (org: string, slug: string) => Promise<unknown> },
  orgLogin: string,
  slug: string
): Promise<void> => {
  try {
    await gitProvider.deleteTeam(orgLogin, slug);
  } catch (error: unknown) {
    console.error(`[team] could not roll back provider team ${orgLogin}/${slug}`, error);
  }
};

const requireName = (name: string | null | undefined): string => {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) {
    throw new TeamServiceError('invalid_name', '[team] a team name is required');
  }
  return trimmed;
};

/**
 * Load the classroom and narrow its git organization in one step, so callers
 * get a non-null `orgLogin` instead of asserting one at every provider call.
 */
const loadClassroomOrg = async (classroomId: string) => {
  const classroom = await classroomService.findById(classroomId);
  if (!classroom) {
    throw new TeamServiceError('classroom_not_found', `[team] classroom ${classroomId} not found`);
  }
  const gitOrganization = classroom.git_organization;
  if (!gitOrganization?.login) {
    throw new TeamServiceError(
      'no_org_configured',
      `[team] classroom ${classroomId} has no git organization`
    );
  }
  // Teams live at the org on Github, under `<class subgroup>/teams` on
  // GitLab; team repos sit where every student repo does.
  const teamsParent = teamsNamespace(classroom);
  const reposParent = repoNamespace(classroom);
  if (!teamsParent || !reposParent) {
    throw new TeamServiceError(
      'no_org_configured',
      `[team] classroom ${classroomId} has no Gitlab class subgroup`
    );
  }
  return {
    classroom,
    gitOrganization,
    orgLogin: teamsParent,
    reposParent,
    // A git-less classroom's teams are rows only: nothing here reaches a provider.
    native: isNativeOrg(gitOrganization),
  };
};

/**
 * The provider-side username to add to a team: the GitLab username on a GitLab
 * classroom (a user's Classmoji login may differ from it, e.g. "alice-2"),
 * the Github login otherwise, or null when Github no longer has the account.
 */
const providerUsername = async (
  gitOrganization: Parameters<typeof getGitProvider>[0],
  user: { id: string; login: string | null },
  fallback: string
): Promise<string | null> => {
  if (gitOrganization.provider !== 'GITLAB') {
    // The stored login may be stale (renamed, or since claimed by someone
    // else): use whoever holds the user's Github account id now.
    return userService.currentGithubLogin(
      getGitProvider(gitOrganization) as GitHubProvider,
      user.id,
      user.login ?? fallback
    );
  }
  const usernames = await userService.findProviderUsernames([user.id], 'GITLAB');
  const username = usernames.get(user.id);
  if (!username) {
    throw new TeamServiceError(
      'user_not_found',
      `[team] ${user.login ?? fallback} has no Gitlab account connected`
    );
  }
  return username;
};

/** The stored provider id of a team: instance-scoped on a self-managed GitLab. */
const storedTeamId = (
  gitOrganization: { provider: string; gitlab_instance_id?: string | null },
  id: number | string
): string =>
  gitOrganization.provider === 'GITLAB'
    ? scopeGitlabId(gitOrganization.gitlab_instance_id ?? null, id)
    : String(id);

/**
 * Resolve a team by slug OR id, ALWAYS scoped to the classroom. Every mutation
 * starts here, which is what keeps a caller from naming a team in a classroom
 * they were not authorized for (or a classroom team with no local row).
 */
const resolveTeam = async (classroomId: string, slugOrId: string) => {
  const team = await getPrisma().team.findFirst({
    where: {
      classroom_id: classroomId,
      OR: [{ slug: slugOrId }, { id: slugOrId }],
    },
  });
  if (!team) {
    throw new TeamServiceError(
      'team_not_found',
      `[team] no team "${slugOrId}" in classroom ${classroomId}`
    );
  }
  return team;
};

/**
 * Split the requested tag ids into ones that really are Tags of this classroom
 * and ones that are not. Tag is classroom-scoped, so an id from another
 * classroom is reported as a failure rather than silently attached.
 */
const partitionClassroomTags = async (classroomId: string, tagIds: string[]) => {
  const unique = [...new Set(tagIds)];
  if (unique.length === 0) return { valid: [] as string[], failed: [] as TagFailure[] };

  const tags = await getPrisma().tag.findMany({
    where: { id: { in: unique }, classroom_id: classroomId },
    select: { id: true },
  });
  const found = new Set(tags.map((t: { id: string }) => t.id));

  return {
    valid: unique.filter(id => found.has(id)),
    failed: unique
      .filter(id => !found.has(id))
      .map(id => ({ tagId: id, error: 'invalid' as const })),
  };
};

/**
 * Attach tags one at a time so a single bad id cannot abort the rest (the
 * routes used to Promise.all these and lose every result on the first reject).
 * A unique-constraint violation means the tag is already on the team — that is
 * the desired end state, so it counts as added; `attached` lists only the
 * links this call wrote.
 */
const attachTags = async (teamId: string, tagIds: string[]) => {
  const added: string[] = [];
  const attached: string[] = [];
  const failed: TagFailure[] = [];

  for (const tagId of tagIds) {
    try {
      await teamTagService.create(teamId, tagId);
      added.push(tagId);
      attached.push(tagId);
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        added.push(tagId);
        continue;
      }
      failed.push({
        tagId,
        error: failureReason(`attach tag ${tagId} to team ${teamId}`, error, 'db_error'),
      });
    }
  }

  return { added, attached, failed };
};

const toSummary = (team: { id: string; name: string; slug: string; is_visible: boolean }) => ({
  id: team.id,
  name: team.name,
  slug: team.slug,
  isVisible: team.is_visible,
});

/**
 * Create a team on the git provider and mirror it locally.
 *
 * Order matters: the name is validated and the predicted slug is checked
 * against the reserved classroom-team suffixes and against the provider BEFORE
 * anything is created, so a rejected request usually never reaches the
 * provider at all. Tag ids are resolved in the same pre-flight pass.
 *
 * The prediction is not the last word, though — the provider derives the real
 * slug and folds punctuation the prediction leaves alone, so both checks run
 * again on the slug it returns. If the real slug fails one of them the
 * provider team is deleted again and the call is refused, so no local row is
 * ever created on a slug that the pre-flight checks would have rejected.
 *
 * `isVisible` maps to Team.is_visible and defaults to false here, which is the
 * schema default and what the "Secret" option in the web form has always meant.
 * That default is this path's, not the product's: teams a student forms for
 * themselves (team.createWithMembershipAndTag) and teams brought in by the
 * GitHub Classroom import are both stored is_visible = true.
 *
 * No read path GATES on the flag anywhere in the product. Several places read
 * it and echo it back — the MCP teams resource returns it on each row, and
 * team_create reports it — but nothing filters or hides a team by it: the MCP
 * team list shows a student their own teams and the teaching team every team,
 * whatever the flag says. Whether it should drive a read path again is an open
 * product question, which is why the column stays.
 *
 * Every team is created under at least one tag of this classroom. The rule is
 * checked in the pre-flight pass, so a request with no valid tag is refused
 * with `tag_required` before the provider is called. Ids from another classroom
 * are reported in `tagsFailed` and the rest are used. The tags are written in
 * the same create as the local row: if that write fails the provider team is
 * deleted again and the error is thrown, so a team never exists untagged.
 *
 * Recorded for `actor`: TEAMS / CREATE on the team, with `team_id`, `slug`,
 * `is_visible` and the `tags_added` / `tags_failed` counts.
 */
export const createTeam = async ({
  classroomId,
  name,
  isVisible = false,
  tagIds,
  actor,
}: {
  classroomId: string;
  name: string;
  isVisible?: boolean;
  tagIds: string[];
  actor: AuditActor | null;
}): Promise<CreateTeamResult> => {
  const trimmedName = requireName(name);
  const { gitOrganization, orgLogin, native } = await loadClassroomOrg(classroomId);

  const predictedSlug = native ? requireNativeSlug(trimmedName) : predictTeamSlug(trimmedName);
  if (isReservedSlug(predictedSlug)) {
    throw new TeamServiceError(
      'reserved_name',
      `[team] "${trimmedName}" is reserved for classroom teams`
    );
  }

  const { valid: validTagIds, failed: tagsFailed } = await partitionClassroomTags(
    classroomId,
    tagIds
  );
  if (validTagIds.length === 0) {
    throw new TeamServiceError(
      'tag_required',
      '[team] a team needs at least one tag of this classroom'
    );
  }

  if (native) {
    return createNativeTeam({
      classroomId,
      name: trimmedName,
      slug: predictedSlug,
      isVisible,
      validTagIds,
      tagsFailed,
      actor,
    });
  }

  const gitProvider = getGitProvider(gitOrganization);

  // A team already sitting on the predicted slug would be silently adopted by
  // the create call, so refuse. Only a 404 means the slug is free — a rate
  // limit or a bad token must surface as itself, not as "name taken".
  try {
    await gitProvider.getTeam(orgLogin, predictedSlug);
    throw new TeamServiceError(
      'name_collision',
      `[team] a team named "${trimmedName}" already exists in ${orgLogin}`
    );
  } catch (error: unknown) {
    if (error instanceof TeamServiceError) throw error;
    if (!isProviderNotFound(error)) throw error;
  }

  const providerTeam = await gitProvider.createTeam(orgLogin, trimmedName);

  // The provider is authoritative for the slug and derives it from more than
  // whitespace, so both pre-flight checks are repeated against the slug it
  // actually returned. A team that lands on a slug those checks refuse is
  // removed again before anything is stored locally.
  const authoritativeSlug = providerTeam.slug;
  if (isReservedSlug(authoritativeSlug)) {
    await rollbackProviderTeam(gitProvider, orgLogin, authoritativeSlug);
    throw new TeamServiceError(
      'reserved_name',
      `[team] "${trimmedName}" resolves to a reserved team slug`
    );
  }
  const localCollision = await teamService.findBySlugAndClassroomId(authoritativeSlug, classroomId);
  if (localCollision) {
    await rollbackProviderTeam(gitProvider, orgLogin, authoritativeSlug);
    throw new TeamServiceError(
      'name_collision',
      `[team] a team with slug "${authoritativeSlug}" already exists in this classroom`
    );
  }

  let team;
  try {
    team = await teamService.create({
      providerId: storedTeamId(gitOrganization, providerTeam.id),
      provider: gitOrganization.provider as GitProviderEnum,
      name: providerTeam.name,
      slug: providerTeam.slug,
      classroomId,
      isVisible,
      tagIds: validTagIds,
    });
  } catch (error: unknown) {
    // A unique violation means another local row already holds this slug or
    // this provider team. The provider create adopts an existing team of the
    // same name, so two requests racing on one name both get the same provider
    // team, and it belongs to the row that was written: it is not deleted.
    if (isUniqueViolation(error)) {
      throw new TeamServiceError(
        'name_collision',
        `[team] a team with slug "${authoritativeSlug}" already exists`
      );
    }
    await rollbackProviderTeam(gitProvider, orgLogin, authoritativeSlug);
    throw error;
  }

  return recordCreated({ classroomId, team, validTagIds, tagsFailed, actor });
};

/** The TEAMS / CREATE row of a made team, and the create's answer. */
const recordCreated = async ({
  classroomId,
  team,
  validTagIds,
  tagsFailed,
  actor,
}: {
  classroomId: string;
  team: { id: string; name: string; slug: string; is_visible: boolean };
  validTagIds: string[];
  tagsFailed: TagFailure[];
  actor: AuditActor | null;
}): Promise<CreateTeamResult> => {
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'TEAMS',
    resourceId: team.id,
    action: 'CREATE',
    data: {
      team_id: team.id,
      slug: team.slug,
      is_visible: team.is_visible,
      tags_added: validTagIds.length,
      tags_failed: tagsFailed.length,
    },
  });

  return {
    team: toSummary(team),
    tagsAdded: validTagIds,
    tagsFailed,
    audit,
  };
};

/**
 * createTeam in a git-less classroom: the row alone (no provider, no provider
 * id), on the slug `nativeTeamSlug` derived. The name and tags were checked
 * by the caller; a slug already used in this classroom is `name_collision`,
 * checked first and again by the unique index if two creates race.
 */
const createNativeTeam = async ({
  classroomId,
  name,
  slug,
  isVisible,
  validTagIds,
  tagsFailed,
  actor,
}: {
  classroomId: string;
  name: string;
  slug: string;
  isVisible: boolean;
  validTagIds: string[];
  tagsFailed: TagFailure[];
  actor: AuditActor | null;
}): Promise<CreateTeamResult> => {
  const collision = () =>
    new TeamServiceError(
      'name_collision',
      `[team] a team with slug "${slug}" already exists in this classroom`
    );
  if (await teamService.findBySlugAndClassroomId(slug, classroomId)) throw collision();

  let team;
  try {
    team = await teamService.create({
      providerId: null,
      provider: null,
      name,
      slug,
      classroomId,
      isVisible,
      tagIds: validTagIds,
    });
  } catch (error: unknown) {
    if (isUniqueViolation(error)) throw collision();
    throw error;
  }

  return recordCreated({ classroomId, team, validTagIds, tagsFailed, actor });
};

/**
 * Delete a team from the git provider and locally.
 *
 * The local row is resolved first: an unknown slug is rejected before anything
 * reaches the provider (the route used to delete the provider team on a
 * client-supplied slug and only then discover there was no local row to
 * delete). A provider 404 is tolerated — the team already being gone there is
 * the desired end state, and the local row still needs removing.
 *
 * The linked repository records go with the team (and take their submissions,
 * grades and analytics with them), so they are counted BEFORE the delete and
 * reported back: callers cannot describe what a delete cost afterwards.
 *
 * Recorded for `actor`: TEAMS / DELETE on the team, with `team_id`, `slug`,
 * `removed_from_provider`, `repos_deleted` and `deleted_repo_names`.
 */
export const deleteTeam = async ({
  classroomId,
  slugOrId,
  deleteOnProvider = false,
  actor,
}: {
  classroomId: string;
  slugOrId: string;
  /**
   * Also delete the team and its repositories on GitHub. Off by default: a
   * delete here is a Classmoji bookkeeping change, and the students' work on
   * GitHub is the instructor's call to remove.
   */
  deleteOnProvider?: boolean;
  actor: AuditActor | null;
}): Promise<DeleteTeamResult> => {
  const { gitOrganization, orgLogin, reposParent, native } = await loadClassroomOrg(classroomId);
  const team = await resolveTeam(classroomId, slugOrId);

  const teamWithRepos = await teamService.findByIdWithRepositories(team.id);
  const repositories = teamWithRepos?.git_repos ?? [];
  const deletedRepoNames = repositories
    .slice(0, MAX_REPORTED_REPO_NAMES)
    .map((repo: { name: string }) => repo.name);

  let removedFromProvider = false;
  // A git-less classroom has no provider team to remove.
  if (deleteOnProvider && !native) {
    const gitProvider = getGitProvider(gitOrganization);
    removedFromProvider = true;
    try {
      await gitProvider.deleteTeam(orgLogin, team.slug);
    } catch (error: unknown) {
      if (!isProviderNotFound(error)) throw error;
      removedFromProvider = false;
    }
    for (const repo of repositories as Array<{ name: string }>) {
      try {
        await gitProvider.deleteRepository(reposParent, repo.name);
      } catch (error: unknown) {
        if (!isProviderNotFound(error)) throw error;
      }
    }
  }

  await teamService.deleteBySlug(classroomId, team.slug);

  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'TEAMS',
    resourceId: team.id,
    action: 'DELETE',
    data: {
      team_id: team.id,
      slug: team.slug,
      removed_from_provider: removedFromProvider,
      repos_deleted: repositories.length,
      deleted_repo_names: deletedRepoNames,
    },
  });

  return {
    id: team.id,
    name: team.name,
    slug: team.slug,
    removedFromProvider,
    reposDeleted: repositories.length,
    deletedRepoNames,
    audit,
  };
};

/**
 * Rename a team and cascade the new slug onto every linked repository.
 *
 * The local collision check runs against the PREDICTED slug before the provider
 * rename, so a name already taken in this classroom is refused while the
 * provider team is still untouched. GitHub derives the real slug, so the check
 * is repeated against the slug it returns.
 *
 * Repositories are renamed one at a time, throttled, and each failure is
 * isolated: only successful renames are persisted (in one transaction with the
 * team rename).
 *
 * IMPORTANT: a repository in `failed` CANNOT be recovered by running the rename
 * again. The team already carries the new slug, so the old `-{oldSlug}` suffix
 * no longer matches anything on a second pass — those repositories have to be
 * renamed by hand on the provider. Callers must surface `failed`.
 *
 * Recorded for `actor` when the write changed the stored name, the slug or a
 * repository's name (as read under the team row's lock in that write): TEAMS /
 * UPDATE on the team, with `team_id`, `new_slug`, `previous_slug` (the stored
 * one the write replaced), the `renamed_repos` count (repositories whose name
 * changed) and the names of the `failed_repos`. A rename to the name the team
 * already has writes no row, whatever its repositories.
 */
export const renameTeam = async ({
  classroomId,
  slugOrId,
  newName,
  actor,
}: {
  classroomId: string;
  slugOrId: string;
  newName: string;
  actor: AuditActor | null;
}): Promise<RenameTeamResult> => {
  const trimmedName = requireName(newName);
  const { gitOrganization, orgLogin, reposParent, native } = await loadClassroomOrg(classroomId);

  if (native) {
    return renameNativeTeam({ classroomId, slugOrId, trimmedName, actor });
  }

  if (gitOrganization.provider !== 'GITHUB' && gitOrganization.provider !== 'GITLAB') {
    throw new TeamServiceError(
      'provider_unsupported',
      '[team] renaming a team is only supported for Github and Gitlab'
    );
  }

  const team = await resolveTeam(classroomId, slugOrId);

  const predictedSlug = predictTeamSlug(trimmedName);
  if (isReservedSlug(predictedSlug)) {
    throw new TeamServiceError(
      'reserved_name',
      `[team] "${trimmedName}" is reserved for classroom teams`
    );
  }

  // Pre-flight collision check against the predicted slug. The provider rename
  // has no rollback, so the local conflict has to be caught before it runs.
  await assertSlugFree({
    classroomId,
    slug: predictedSlug,
    teamId: team.id,
    currentSlug: team.slug,
  });

  const teamWithRepos = await teamService.findByIdWithRepositories(team.id);
  const repositories = teamWithRepos?.git_repos ?? [];

  const gitProvider = getGitProvider(gitOrganization);
  const updated = await gitProvider.updateTeam(orgLogin, team.slug, { name: trimmedName });
  const newSlug = updated.slug;

  // GitHub is authoritative for the slug and may not produce the predicted one
  // (it folds punctuation the prediction leaves alone), so BOTH pre-flight
  // checks are repeated here. This runs before the repository cascade and
  // before anything local is written, so a refusal leaves Classmoji untouched
  // — but the provider rename has already happened, so the previous name is
  // put back best-effort first.
  if (isReservedSlug(newSlug)) {
    try {
      await gitProvider.updateTeam(orgLogin, newSlug, { name: team.name });
    } catch (error: unknown) {
      console.error(`[team] could not restore the provider name for ${orgLogin}/${newSlug}`, error);
    }
    throw new TeamServiceError(
      'reserved_name',
      `[team] "${trimmedName}" resolves to a reserved team slug`
    );
  }
  await assertSlugFree({ classroomId, slug: newSlug, teamId: team.id, currentSlug: team.slug });

  const oldSuffix = `-${team.slug}`;
  const failed: RepoRenameFailure[] = [];
  const succeeded: { id: string; name: string }[] = [];

  const renameQueue = queue<(typeof repositories)[number]>(async repo => {
    if (!repo.name.includes(oldSuffix)) {
      return;
    }
    const newRepoName = repo.name.split(oldSuffix).join(`-${newSlug}`);
    try {
      await gitProvider.updateRepo(reposParent, repo.name, { name: newRepoName });
      succeeded.push({ id: repo.id, name: newRepoName });
    } catch (error: unknown) {
      failed.push({
        name: repo.name,
        error: failureReason(`rename repo ${reposParent}/${repo.name}`, error, 'provider_error'),
      });
    }
    await sleep(PROVIDER_THROTTLE_MS);
  }, 1);

  if (repositories.length > 0) {
    renameQueue.push(repositories);
    await renameQueue.drain();
  }

  const written = await teamService.renameAndRepos({
    teamId: team.id,
    newName: updated.name,
    newSlug,
    repoRenames: succeeded,
  });

  // A repo's autograding token is signed over its full path, and the paths
  // just changed: re-provision the workflows of every repository these repos
  // belong to (bot commits, never submissions), or their CI reports would be
  // refused as someone else's.
  await reprovisionAutograding(
    classroomId,
    repositories
      .filter(repo => succeeded.some(s => s.id === repo.id))
      .map(repo => (repo as { repository_id?: string | null }).repository_id)
  );

  // Decided from the write: what the stored row held under its lock.
  const changed =
    written.previousName !== updated.name ||
    written.previousSlug !== newSlug ||
    written.changedRepos.length > 0;
  const audit = changed
    ? await recordForActor(actor, {
        classroomId,
        resourceType: 'TEAMS',
        resourceId: team.id,
        action: 'UPDATE',
        data: {
          team_id: team.id,
          new_slug: newSlug,
          previous_slug: written.previousSlug,
          renamed_repos: written.changedRepos.length,
          failed_repos: failed.map(f => f.name),
        },
      })
    : NO_SERVICE_AUDIT;

  return {
    teamId: team.id,
    newName: updated.name,
    newSlug,
    renamedRepos: succeeded.map(r => r.name),
    failed,
    audit,
  };
};

/**
 * renameTeam in a git-less classroom: the row's name and slug only (its slug
 * from `nativeTeamSlug`). Such a classroom has no repositories, so nothing
 * cascades. Recorded like renameTeam, with `renamed_repos: 0` and no
 * `failed_repos`; a rename that changes nothing writes no row.
 */
const renameNativeTeam = async ({
  classroomId,
  slugOrId,
  trimmedName,
  actor,
}: {
  classroomId: string;
  slugOrId: string;
  trimmedName: string;
  actor: AuditActor | null;
}): Promise<RenameTeamResult> => {
  const team = await resolveTeam(classroomId, slugOrId);
  const newSlug = requireNativeSlug(trimmedName);
  await assertSlugFree({
    classroomId,
    slug: newSlug,
    teamId: team.id,
    currentSlug: team.slug,
  });

  let written;
  try {
    written = await teamService.renameAndRepos({
      teamId: team.id,
      newName: trimmedName,
      newSlug,
      repoRenames: [],
    });
  } catch (error: unknown) {
    // Another rename or create took the slug between the check and the write.
    if (isUniqueViolation(error)) {
      throw new TeamServiceError(
        'name_collision',
        `[team] a team with slug "${newSlug}" already exists in this classroom`
      );
    }
    throw error;
  }

  const changed = written.previousName !== trimmedName || written.previousSlug !== newSlug;
  const audit = changed
    ? await recordForActor(actor, {
        classroomId,
        resourceType: 'TEAMS',
        resourceId: team.id,
        action: 'UPDATE',
        data: {
          team_id: team.id,
          new_slug: newSlug,
          previous_slug: written.previousSlug,
          renamed_repos: 0,
          failed_repos: [],
        },
      })
    : NO_SERVICE_AUDIT;

  return {
    teamId: team.id,
    newName: trimmedName,
    newSlug,
    renamedRepos: [],
    failed: [],
    audit,
  };
};

/** Re-run autograde provisioning for these repositories (those with tests). Best-effort. */
async function reprovisionAutograding(
  classroomId: string,
  repositoryIds: Array<string | null | undefined>
): Promise<void> {
  const ids = [...new Set(repositoryIds.filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return;
  try {
    const [classroom, withTests] = await Promise.all([
      getPrisma().classroom.findUnique({ where: { id: classroomId }, select: { slug: true } }),
      getPrisma().repository.findMany({
        where: { id: { in: ids }, autograding_tests: { some: {} } },
        select: { id: true },
      }),
    ]);
    if (!classroom) return;
    const { tasks } = await import('@trigger.dev/sdk');
    for (const repository of withTests) {
      await tasks.trigger('dispatch_autograde_workflow', {
        repositoryId: repository.id,
        classroomSlug: classroom.slug,
      });
    }
  } catch (error: unknown) {
    console.error('[team] could not re-provision autograding after a rename', error);
  }
}

const assertSlugFree = async ({
  classroomId,
  slug,
  teamId,
  currentSlug,
}: {
  classroomId: string;
  slug: string;
  teamId: string;
  currentSlug: string;
}) => {
  if (slug === currentSlug) return;
  const existing = await teamService.findBySlugAndClassroomId(slug, classroomId);
  if (existing && existing.id !== teamId) {
    throw new TeamServiceError(
      'name_collision',
      `[team] a team with slug "${slug}" already exists in this classroom`
    );
  }
};

/**
 * Add members to a team by login, sequentially and throttled.
 *
 * Every login is reported: an unknown user (`not_found`), a user who is not a
 * member of this classroom (`invalid`, no provider call), a provider rejection
 * or a failed membership write lands in `failed` with its reason and the
 * remaining logins still run. The route used to let the whole queue die on the first bad login
 * and still report success. The local write is an upsert, so re-adding an
 * existing member is a no-op rather than an error.
 *
 * Recorded for `actor` when at least one membership was created: ONE TEAMS /
 * UPDATE row on the team, with `team_id`, `slug`, the `succeeded` and
 * `failed` logins (as team_members_add recorded them) and the `user_ids` of
 * the members this call added. Nobody added (every login failed, or each was
 * already on the team): no row.
 */
export const addTeamMembers = async ({
  classroomId,
  slugOrId,
  logins,
  actor,
}: {
  classroomId: string;
  slugOrId: string;
  logins: string[];
  actor: AuditActor | null;
}): Promise<AddTeamMembersResult> => {
  const { gitOrganization, orgLogin, native } = await loadClassroomOrg(classroomId);
  const team = await resolveTeam(classroomId, slugOrId);
  // Made on the first login that reaches the provider.
  let gitProvider: ReturnType<typeof getGitProvider> | null = null;

  // Only members of this classroom (any role, any invite state) join its
  // teams; anyone else is reported `invalid` before any provider call.
  const memberIds = new Set(
    (
      await getPrisma().classroomMembership.findMany({
        where: { classroom_id: classroomId },
        select: { user_id: true },
      })
    ).map(m => m.user_id)
  );

  const succeeded: { login: string }[] = [];
  const failed: MemberFailure[] = [];
  const addedUserIds: string[] = [];

  const membersQueue = queue<string>(async login => {
    if (native) {
      // A git-less classroom: the key is a member's user id (or their one
      // username among this classroom's members), and only the row is written.
      try {
        const user = await findNativeMember(classroomId, login);
        if (!user) {
          failed.push({ login, error: 'not_found' });
          return;
        }
        const { added } = await teamMembershipService.addMemberToTeam(team, user.id, null);
        if (added) addedUserIds.push(user.id);
        succeeded.push({ login: user.login ?? user.id });
      } catch (error: unknown) {
        failed.push({
          login,
          error: failureReason(`add ${login} to team ${team.slug}`, error, 'db_error'),
        });
      }
      return;
    }
    try {
      const user = await findUserByLogin(login, gitOrganization);
      if (!user) {
        failed.push({ login, error: 'not_found' });
        return;
      }
      if (!memberIds.has(user.id)) {
        failed.push({ login, error: 'invalid' });
        return;
      }
      const canonicalLogin = await providerUsername(gitOrganization, user, login);
      if (!canonicalLogin) {
        failed.push({ login, error: 'not_found' });
        return;
      }
      gitProvider ??= getGitProvider(gitOrganization);
      await gitProvider.addTeamMember(orgLogin, team.slug, canonicalLogin);
      // This call's own row below records the added members.
      const { added } = await teamMembershipService.addMemberToTeam(team, user.id, null);
      if (added) addedUserIds.push(user.id);
      succeeded.push({ login: canonicalLogin });
    } catch (error: unknown) {
      failed.push({
        login,
        error: failureReason(`add ${login} to team ${team.slug}`, error, 'provider_error'),
      });
    }
    await sleep(PROVIDER_THROTTLE_MS);
  }, 1);

  if (logins.length > 0) {
    membersQueue.push(logins);
    await membersQueue.drain();
  }

  const audit =
    addedUserIds.length > 0
      ? await recordForActor(actor, {
          classroomId,
          resourceType: 'TEAMS',
          resourceId: team.id,
          action: 'UPDATE',
          data: {
            team_id: team.id,
            slug: team.slug,
            succeeded: succeeded.map(s => s.login),
            failed: failed.map(f => f.login),
            user_ids: addedUserIds,
          },
        })
      : NO_SERVICE_AUDIT;

  return { succeeded, failed, audit };
};

/**
 * Remove one member from a team.
 *
 * Both the team AND the user are resolved before the provider call — the route
 * used to fire the provider removal and only then blow up on a login that named
 * nobody. The local removal is a deleteMany, so a membership row that is already
 * gone is not an error.
 *
 * Recorded for `actor` when a membership was removed, or when the provider
 * removal ran: TEAMS / UPDATE on the team, with `team_id`, `login`, `removed`
 * (whether a local membership row went) and the member's `user_id`. No
 * provider call and no membership row to remove: no row.
 */
export const removeTeamMember = async ({
  classroomId,
  slugOrId,
  login,
  actor,
}: {
  classroomId: string;
  slugOrId: string;
  login: string;
  actor: AuditActor | null;
}): Promise<RemoveTeamMemberResult> => {
  const { gitOrganization, orgLogin, native } = await loadClassroomOrg(classroomId);
  const team = await resolveTeam(classroomId, slugOrId);

  if (native) {
    return removeNativeTeamMember({ classroomId, team, login, actor });
  }

  const user = await findUserByLogin(login, gitOrganization);
  if (!user) {
    throw new TeamServiceError('user_not_found', `[team] no user with login ${login}`);
  }
  const canonicalLogin = await providerUsername(gitOrganization, user, login);

  // Github no longer has the account: nothing to remove there, only here.
  if (canonicalLogin) {
    const gitProvider = getGitProvider(gitOrganization);
    await gitProvider.removeTeamMember(orgLogin, team.slug, canonicalLogin);
  }

  // This call's own row below records the removal.
  const { count } = await teamMembershipService.removeMemberFromTeam(team, user.id, null);
  const recordedLogin = canonicalLogin ?? login;

  // The provider removal is a change of its own, whether or not a local row went.
  const audit =
    count > 0 || canonicalLogin
      ? await recordForActor(actor, {
          classroomId,
          resourceType: 'TEAMS',
          resourceId: team.id,
          action: 'UPDATE',
          data: { team_id: team.id, login: recordedLogin, removed: count > 0, user_id: user.id },
        })
      : NO_SERVICE_AUDIT;

  return { teamId: team.id, login: recordedLogin, removed: count > 0, audit };
};

/**
 * removeTeamMember in a git-less classroom: the membership row only. The
 * member is named by user id (or their one username among this classroom's
 * members); anyone else is `user_not_found`. Recorded like removeTeamMember
 * when a row went; nothing removed, no row.
 */
const removeNativeTeamMember = async ({
  classroomId,
  team,
  login,
  actor,
}: {
  classroomId: string;
  team: { id: string; slug: string; classroom_id: string };
  login: string;
  actor: AuditActor | null;
}): Promise<RemoveTeamMemberResult> => {
  const user = await findNativeMember(classroomId, login);
  if (!user) {
    throw new TeamServiceError('user_not_found', `[team] no member ${login} in this classroom`);
  }
  const { count } = await teamMembershipService.removeMemberFromTeam(team, user.id, null);
  const recordedLogin = user.login ?? user.id;
  const audit =
    count > 0
      ? await recordForActor(actor, {
          classroomId,
          resourceType: 'TEAMS',
          resourceId: team.id,
          action: 'UPDATE',
          data: {
            team_id: team.id,
            login: recordedLogin,
            removed: true,
            user_id: user.id,
          },
        })
      : NO_SERVICE_AUDIT;
  return { teamId: team.id, login: recordedLogin, removed: count > 0, audit };
};

/**
 * Attach tags to a team.
 *
 * The team is resolved through the classroom (the route trusted a client-sent
 * teamId with no classroom check) and every tag id is checked against this
 * classroom's tags before anything is written. Results are per tag.
 *
 * Recorded for `actor` when at least one link was written: TEAMS / UPDATE on
 * the team, with `team_id`, `added` (every tag now on it from this call's
 * list), the ids that `failed`, and `attached` (the links this call wrote).
 * Every tag already there, or none valid: no row.
 */
export const addTeamTags = async ({
  classroomId,
  slugOrId,
  tagIds,
  actor,
}: {
  classroomId: string;
  slugOrId: string;
  tagIds: string[];
  actor: AuditActor | null;
}): Promise<AddTeamTagsResult> => {
  const team = await resolveTeam(classroomId, slugOrId);
  const { valid, failed: invalid } = await partitionClassroomTags(classroomId, tagIds);
  const { added, attached, failed } = await attachTags(team.id, valid);
  const allFailed = [...invalid, ...failed];

  const audit =
    attached.length > 0
      ? await recordForActor(actor, {
          classroomId,
          resourceType: 'TEAMS',
          resourceId: team.id,
          action: 'UPDATE',
          data: {
            team_id: team.id,
            added,
            failed: allFailed.map(f => f.tagId),
            attached,
          },
        })
      : NO_SERVICE_AUDIT;

  return { added, failed: allFailed, audit };
};

/**
 * Detach a tag from a team.
 *
 * The TeamTag row is resolved THROUGH its team's classroom, so an id that
 * belongs to another classroom simply does not resolve (the plain delete it
 * replaces took any id at all).
 *
 * A team keeps at least one tag: removing its last one is refused with
 * `tag_required`. Deleting a whole Tag still cascades to its TeamTag rows;
 * that is a different act and is not covered here.
 *
 * Recorded for `actor` after the commit: TEAMS / UPDATE on the team, with
 * `team_id`, `tag_id` and `team_tag_id`.
 */
export const removeTeamTag = async ({
  classroomId,
  teamTagId,
  actor,
}: {
  classroomId: string;
  teamTagId: string;
  actor: AuditActor | null;
}): Promise<RemoveTeamTagResult> => {
  // The count and the delete it authorizes must see the same state, so they run
  // in ONE transaction behind a row lock on the team. Two removals of the
  // team's last two tags serialize on that lock, and the second one counts the
  // tags the first one left behind.
  const removed = await getPrisma().$transaction(async tx => {
    const teamTag = await tx.teamTag.findFirst({
      where: { id: teamTagId, team: { classroom_id: classroomId } },
      select: { id: true, team_id: true, tag_id: true },
    });
    if (!teamTag) {
      throw new TeamServiceError(
        'tag_not_found',
        `[team] no team tag ${teamTagId} in classroom ${classroomId}`
      );
    }

    await tx.$queryRaw`SELECT id FROM teams WHERE id = ${teamTag.team_id} FOR UPDATE`;
    const tagCount = await tx.teamTag.count({ where: { team_id: teamTag.team_id } });
    if (tagCount <= 1) {
      throw new TeamServiceError('tag_required', "[team] a team's last tag cannot be removed");
    }

    await tx.teamTag.delete({ where: { id: teamTag.id } });

    return { teamTagId: teamTag.id, teamId: teamTag.team_id, tagId: teamTag.tag_id };
  });
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'TEAMS',
    resourceId: removed.teamId,
    action: 'UPDATE',
    data: { team_id: removed.teamId, tag_id: removed.tagId, team_tag_id: removed.teamTagId },
  });
  return { ...removed, audit };
};

/**
 * Git usernames are case-insensitive while Postgres is not, so match the stored
 * username insensitively — 'Ada' and 'ada' are the same person. Only id/login
 * are needed here, unlike user.service.findByGitUsername which pulls the whole graph.
 */
const findUserByLogin = async (login: string, scope: GitUsernameScope) => {
  const user = await getPrisma().user.findFirst({
    where: whereGitUsername(login.replace('@', '').trim(), scope),
    select: { id: true, ...GIT_IDENTITY },
  });
  return user ? withLogin(user, gitScopeProvider(scope)) : null;
};

/**
 * A member of this classroom (any role, any invite state) named by user id,
 * which is how a git-less classroom names people (`memberPathKey`), or else
 * by a Github or Gitlab username that exactly one of its members holds. Never
 * anyone outside the classroom. `login` is their username when the match was
 * by username, else null.
 */
const findNativeMember = async (
  classroomId: string,
  key: string
): Promise<{ id: string; login: string | null } | null> => {
  const trimmed = key.replace('@', '').trim();
  if (!trimmed) return null;
  const inClassroom = {
    classroom_memberships: { some: { classroom_id: classroomId } },
  };
  const byId = await getPrisma().user.findFirst({
    where: { id: trimmed, ...inClassroom },
    select: { id: true },
  });
  if (byId) return { id: byId.id, login: null };
  const byUsername = await getPrisma().user.findMany({
    where: {
      ...inClassroom,
      accounts: {
        some: { username: { equals: trimmed, mode: 'insensitive' } },
      },
    },
    select: { id: true },
    take: 2,
  });
  return byUsername.length === 1 ? { id: byUsername[0]!.id, login: trimmed } : null;
};

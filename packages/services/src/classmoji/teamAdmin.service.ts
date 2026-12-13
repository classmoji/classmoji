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
import {
  classSpecificTeamName,
  GITHUB_TEAM_NAME_MAX,
  withLogin,
  type RepoDeleteSkip,
} from '@classmoji/utils';
import { reportError } from '@classmoji/utils/error-report';
import type { GitProvider as GitProviderEnum } from '@classmoji/database/client';

import { getGitProvider } from '../git/index.ts';
import { deleteLocatedRepo, locateProviderRepo, type LocatedRepo } from '../git/deleteRepoById.ts';
import type { GitHubProvider } from '../git/GitHubProvider.ts';
import { sleep } from './sleep.ts';
import { repoNamespace, scopeGitlabId, teamsNamespace } from '@classmoji/utils';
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
    | 'user_not_found'
    | 'provider_team_mismatch';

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
  /** With the provider delete: how many of those repositories went on the provider too. */
  providerReposDeleted: number;
  /** With the provider delete: how many were left there, by why (none: empty). */
  providerReposLeft: Partial<Record<RepoDeleteSkip, number>>;
  /**
   * With the provider delete: the Github team on the team's name is not this
   * team's (another id, or a team with no stored id), so it was left alone.
   */
  providerTeamLeft: boolean;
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

/** How many repository names a delete result lists before it stops. */
const MAX_REPORTED_REPO_NAMES = 20;

/**
 * Undo a provider team that failed the authoritative-slug checks or the local
 * write. Only ever called with a team the same call just made (on Github the
 * create never hands back an existing team).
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
    // Already gone is what the rollback wanted.
    if (isProviderNotFound(error)) return;
    console.error(`[team] could not roll back provider team ${orgLogin}/${slug}`, error);
  }
};

/**
 * A TeamServiceError's message as a sentence for a person: without the
 * `[team]` log prefix, capitalized. Its messages name the team and, for a
 * name nothing can use, what to do.
 */
export const teamServiceErrorText = (error: TeamServiceError): string => {
  const text = error.message.replace(/^\[team\]\s*/, '');
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** What a team's own provider team is, as far as Classmoji may act on it. */
export type ProviderTeamCheck =
  | { state: 'own'; slug: string; name: string | null }
  | { state: 'gone' }
  | { state: 'not_own' };

/** The provider calls the team checks below make. */
interface TeamLookupProvider {
  getTeam: (
    org: string,
    slug: string
  ) => Promise<{ id: number | string; slug: string; name: string }>;
}

/**
 * Whether the provider team on a Classmoji team's slug is that team's own,
 * before anything is done to it or through it. On Github teams are
 * organization-wide and a slug changes hands (a rename on Github, a team
 * deleted and its name taken by another class), so the team found there must
 * carry the id stored on the row: another id, or a row with no stored id (a
 * team brought in by the Github Classroom import), is `not_own`, and a 404 is
 * `gone`. A Gitlab team is a subgroup of the class's own `teams` subgroup, so
 * its path is the class's: `own` with no lookup.
 */
export const checkProviderTeam = async (
  gitProvider: TeamLookupProvider,
  orgLogin: string,
  gitOrganization: { provider: string },
  team: { slug: string; provider_id?: string | null }
): Promise<ProviderTeamCheck> => {
  if (gitOrganization.provider !== 'GITHUB') return { state: 'own', slug: team.slug, name: null };
  if (!team.provider_id) return { state: 'not_own' };
  let found;
  try {
    found = await gitProvider.getTeam(orgLogin, team.slug);
  } catch (error: unknown) {
    if (isProviderNotFound(error)) return { state: 'gone' };
    throw error;
  }
  return String(found.id) === team.provider_id
    ? { state: 'own', slug: found.slug, name: found.name }
    : { state: 'not_own' };
};

/**
 * `checkProviderTeam`, refusing `provider_team_mismatch` unless the team is
 * this team's own. Answers the slug to send and the team's name there.
 */
export const requireOwnProviderTeam = async (
  gitProvider: TeamLookupProvider,
  orgLogin: string,
  gitOrganization: { provider: string },
  team: { slug: string; provider_id?: string | null }
): Promise<{ slug: string; name: string | null }> => {
  const check = await checkProviderTeam(gitProvider, orgLogin, gitOrganization, team);
  if (check.state === 'own') return { slug: check.slug, name: check.name };
  throw new TeamServiceError(
    'provider_team_mismatch',
    check.state === 'gone'
      ? `[team] the Github team of "${team.slug}" is no longer in ${orgLogin}`
      : `[team] the Github team named "${team.slug}" in ${orgLogin} is not this team's, so it was not changed`
  );
};

const providerStatus = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
};

/** Why neither the usual name nor the class-specific one can be used. */
const nameUnavailable = (
  name: string,
  specificName: string,
  orgLogin: string,
  why: 'taken' | 'too_long'
): TeamServiceError =>
  new TeamServiceError(
    'name_collision',
    why === 'too_long'
      ? `[team] "${name}" is taken by another team in the Github organization ${orgLogin}, and its class-specific name "${specificName}" is longer than the ${GITHUB_TEAM_NAME_MAX} characters allowed. Choose another name.`
      : `[team] "${name}" is taken by another team in the Github organization ${orgLogin}, and so is its class-specific name "${specificName}". Choose another name.`
  );

/**
 * Make the Github team of a NEW team of this classroom, never taking one the
 * organization already has: teams are organization-wide, and a team of the
 * same name may be another classroom's (two classes sharing an organization),
 * a team made by hand, or one a delete left on Github.
 *
 * - Under the usual name when Github has no team on its slug.
 * - When it does (or Github refuses the name, 422): under the class-specific
 *   name (`classSpecificTeamName`, slug `<team slug>-<classroom slug>`),
 *   checked first against the reserved suffixes, this classroom's own teams
 *   and the organization's.
 * - A team on either slug that is already one of THIS classroom's teams (by
 *   the id stored on its row) is `name_collision`: the classroom has that team.
 * - When the class-specific name is too long or taken too: `name_collision`,
 *   saying so. Nothing was made.
 *
 * Answers the team Github made (its slug is authoritative) and whether the
 * class-specific name was used. The caller checks the slug again, writes the
 * row, and may delete the team on a failure: it is always one this call made.
 */
export const createGithubTeam = async ({
  gitProvider,
  orgLogin,
  classroomId,
  classroomSlug,
  name,
}: {
  gitProvider: TeamLookupProvider & {
    createTeam: (org: string, name: string) => Promise<{ id: number; slug: string; name: string }>;
  };
  orgLogin: string;
  classroomId: string;
  classroomSlug: string;
  name: string;
}): Promise<{ team: { id: number; slug: string; name: string }; classSpecific: boolean }> => {
  const findTeam = async (slug: string) => {
    try {
      return await gitProvider.getTeam(orgLogin, slug);
    } catch (error: unknown) {
      if (isProviderNotFound(error)) return null;
      throw error;
    }
  };
  const isThisClassroomsTeam = async (id: number | string) =>
    Boolean(
      await getPrisma().team.findFirst({
        where: { classroom_id: classroomId, provider: 'GITHUB', provider_id: String(id) },
        select: { id: true },
      })
    );
  const inClassroom = (slug: string) =>
    new TeamServiceError(
      'name_collision',
      `[team] a team with slug "${slug}" already exists in this classroom`
    );
  /** Github's 422 says the name (or its slug) is taken: null. */
  const create = async (teamName: string) => {
    try {
      return await gitProvider.createTeam(orgLogin, teamName);
    } catch (error: unknown) {
      if (providerStatus(error) === 422) return null;
      throw error;
    }
  };

  const usualSlug = predictTeamSlug(name);
  if (await teamService.findBySlugAndClassroomId(usualSlug, classroomId)) {
    throw inClassroom(usualSlug);
  }
  const usual = await findTeam(usualSlug);
  if (usual && (await isThisClassroomsTeam(usual.id))) throw inClassroom(usualSlug);
  if (!usual) {
    const made = await create(name);
    if (made) return { team: made, classSpecific: false };
  }

  const specificName = classSpecificTeamName(name, classroomSlug);
  const specificSlug = predictTeamSlug(specificName);
  if (specificName.length > GITHUB_TEAM_NAME_MAX) {
    throw nameUnavailable(name, specificName, orgLogin, 'too_long');
  }
  if (isReservedSlug(specificSlug)) {
    throw new TeamServiceError('reserved_name', `[team] "${name}" is reserved for classroom teams`);
  }
  if (await teamService.findBySlugAndClassroomId(specificSlug, classroomId)) {
    throw inClassroom(specificSlug);
  }
  const held = await findTeam(specificSlug);
  if (held) {
    if (await isThisClassroomsTeam(held.id)) throw inClassroom(specificSlug);
    throw nameUnavailable(name, specificName, orgLogin, 'taken');
  }
  const made = await create(specificName);
  if (!made) throw nameUnavailable(name, specificName, orgLogin, 'taken');
  return { team: made, classSpecific: true };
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
 * against the reserved classroom-team suffixes and this classroom's teams
 * BEFORE anything is created, so a rejected request usually never reaches the
 * provider at all. Tag ids are resolved in the same pre-flight pass.
 *
 * On Github the team is made by `createGithubTeam`: never an existing team of
 * the organization, and under the class-specific name when the usual one is
 * taken (the row keeps the name given, its slug is Github's). On Gitlab a
 * subgroup already on the predicted path is refused.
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
 * `is_visible`, the `tags_added` / `tags_failed` counts and, under the
 * class-specific name, `class_specific_name: true`.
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
  const { classroom, gitOrganization, orgLogin } = await loadClassroomOrg(classroomId);
  const isGitHub = gitOrganization.provider === 'GITHUB';

  const predictedSlug = predictTeamSlug(trimmedName);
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

  const gitProvider = getGitProvider(gitOrganization);

  let providerTeam: { id: number; slug: string; name: string };
  let classSpecific = false;
  if (isGitHub) {
    // Never an existing organization team: a taken name gets the
    // class-specific one (createGithubTeam).
    ({ team: providerTeam, classSpecific } = await createGithubTeam({
      gitProvider,
      orgLogin,
      classroomId,
      classroomSlug: classroom.slug,
      name: trimmedName,
    }));
  } else {
    // Gitlab: a subgroup of the class's own `teams` subgroup. One already
    // sitting on the predicted path would be adopted by the create call, so
    // refuse. Only a 404 means the path is free — a rate limit or a bad token
    // must surface as itself, not as "name taken".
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
    providerTeam = await gitProvider.createTeam(orgLogin, trimmedName);
  }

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
      // Under the class-specific name the team keeps the name it was given;
      // only its slug (and its name on Github) carry the classroom's.
      name: classSpecific ? trimmedName : providerTeam.name,
      slug: providerTeam.slug,
      classroomId,
      isVisible,
      tagIds: validTagIds,
    });
  } catch (error: unknown) {
    // A unique violation means another local row already holds this slug or
    // this provider team. On Github the team in hand is always the one this
    // call made, so it goes again. The Gitlab create adopts an existing
    // subgroup of the same path, so two requests racing on one name both get
    // the same subgroup, and it belongs to the row that was written: it is
    // not deleted.
    if (isUniqueViolation(error)) {
      if (isGitHub) await rollbackProviderTeam(gitProvider, orgLogin, authoritativeSlug);
      throw new TeamServiceError(
        'name_collision',
        `[team] a team with slug "${authoritativeSlug}" already exists`
      );
    }
    await rollbackProviderTeam(gitProvider, orgLogin, authoritativeSlug);
    throw error;
  }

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
      ...(classSpecific ? { class_specific_name: true } : {}),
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
 * With `deleteOnProvider`, every team repo is looked up by the id on its row
 * first (`locateProviderRepo`), before anything is deleted, so a bad row or a
 * failed lookup throws with nothing deleted. Then the provider team goes, only
 * when the team on its slug is its own (`checkProviderTeam`; another's is left,
 * `providerTeamLeft`), then
 * each repo still in the class's namespace (never by its stored name, which a
 * rename frees for another repo): on Gitlab by its id, on Github by the owner
 * and name a second lookup just before its delete returns. One already gone,
 * moved elsewhere or waiting to be deleted is left, and counted by why. Any
 * other failure throws with the local rows kept, so the delete can be run
 * again.
 *
 * Recorded for `actor`: TEAMS / DELETE on the team, with `team_id`, `slug`,
 * `removed_from_provider`, `repos_deleted` and `deleted_repo_names`, and with
 * the provider delete `provider_repos_deleted` and `provider_repos_left`
 * (counts by reason). A delete that stops after it deleted something on the
 * provider is recorded before its error is thrown: `partial: true`,
 * `step_failed` (`provider_repo_delete` or `local_delete`), what it did on the
 * provider and `provider_repos_not_reached`; no `repos_deleted`, since the
 * local rows stay.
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
  const { gitOrganization, orgLogin, reposParent } = await loadClassroomOrg(classroomId);
  const team = await resolveTeam(classroomId, slugOrId);
  const gitProvider = getGitProvider(gitOrganization);

  const teamWithRepos = await teamService.findByIdWithRepositories(team.id);
  const repositories = teamWithRepos?.git_repos ?? [];
  const deletedRepoNames = repositories
    .slice(0, MAX_REPORTED_REPO_NAMES)
    .map((repo: { name: string }) => repo.name);

  let removedFromProvider = false;
  let providerTeamLeft = false;
  let providerReposDeleted = 0;
  const providerReposLeft: Partial<Record<RepoDeleteSkip, number>> = {};
  let step: 'provider_repo_delete' | 'local_delete' = 'provider_repo_delete';
  let reposReached = 0;
  const located: Array<{ providerId: string; located: LocatedRepo }> = [];
  const locate = (providerId: string) =>
    locateProviderRepo({
      gitProvider,
      gitOrganization,
      providerId,
      namespace: reposParent,
      namespaceId: gitOrganization.provider === 'GITHUB' ? gitOrganization.provider_id : null,
    });
  if (deleteOnProvider) {
    // Every lookup before any delete: a bad row or a failed lookup throws
    // with the team and every repo still in place.
    for (const repo of repositories as Array<{ provider_id: string }>) {
      located.push({ providerId: repo.provider_id, located: await locate(repo.provider_id) });
    }

    // Only the team's own provider team goes: the Github team on its name
    // must carry the id on its row, or it is someone else's and stays.
    const own = await checkProviderTeam(gitProvider, orgLogin, gitOrganization, team);
    providerTeamLeft = own.state === 'not_own';
    if (own.state === 'own') {
      removedFromProvider = true;
      try {
        await gitProvider.deleteTeam(orgLogin, own.slug);
      } catch (error: unknown) {
        if (!isProviderNotFound(error)) throw error;
        removedFromProvider = false;
      }
    }
  }

  try {
    for (const repo of located) {
      let current = repo.located;
      // Github deletes by owner and name: looked up again just before, so a
      // rename or move since the first lookup is followed. Gitlab deletes by id.
      if (gitOrganization.provider !== 'GITLAB' && !current.skipped) {
        current = await locate(repo.providerId);
      }
      const { deleted, skipped } = await deleteLocatedRepo({
        gitProvider,
        gitOrganization,
        located: current,
      });
      reposReached += 1;
      if (deleted) providerReposDeleted += 1;
      else if (skipped) providerReposLeft[skipped] = (providerReposLeft[skipped] ?? 0) + 1;
    }

    step = 'local_delete';
    await teamService.deleteBySlug(classroomId, team.slug);
  } catch (error: unknown) {
    // Stopped after deleting something on the provider: that is recorded, and
    // the local rows stay so the delete can be run again.
    if (removedFromProvider || providerReposDeleted > 0) {
      await recordForActor(actor, {
        classroomId,
        resourceType: 'TEAMS',
        resourceId: team.id,
        action: 'DELETE',
        data: {
          team_id: team.id,
          slug: team.slug,
          partial: true,
          step_failed: step,
          removed_from_provider: removedFromProvider,
          ...(providerTeamLeft ? { provider_team_left: true } : {}),
          provider_repos_deleted: providerReposDeleted,
          provider_repos_left: providerReposLeft,
          provider_repos_not_reached: located.length - reposReached,
        },
      });
    }
    throw error;
  }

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
      ...(deleteOnProvider
        ? {
            provider_repos_deleted: providerReposDeleted,
            provider_repos_left: providerReposLeft,
            ...(providerTeamLeft ? { provider_team_left: true } : {}),
          }
        : {}),
    },
  });

  return {
    id: team.id,
    name: team.name,
    slug: team.slug,
    removedFromProvider,
    reposDeleted: repositories.length,
    deletedRepoNames,
    providerReposDeleted,
    providerReposLeft,
    providerTeamLeft,
    audit,
  };
};

/**
 * Rename a team and cascade the new slug onto every linked repository.
 *
 * The local collision check runs against the PREDICTED slug before the provider
 * rename, so a name already taken in this classroom is refused while the
 * provider team is still untouched. GitHub derives the real slug, so the check
 * is repeated against the slug it returns. Only the team's own provider team is
 * renamed (`requireOwnProviderTeam`), and a name another team of the Github
 * organization holds gets the class-specific one (as `createGithubTeam`).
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
  const { classroom, gitOrganization, orgLogin, reposParent } = await loadClassroomOrg(classroomId);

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
  // Only the team's own provider team is renamed (checkProviderTeam), and its
  // name there now is what a refusal below puts back.
  const own = await requireOwnProviderTeam(gitProvider, orgLogin, gitOrganization, team);
  const providerName = own.name ?? team.name;

  // On Github a name another team of the organization holds is refused (422):
  // the team takes the class-specific name instead, checked first like the
  // usual one. Renaming never takes over another team.
  let updated: { id: number | string; slug: string; name: string };
  let classSpecific = false;
  try {
    updated = await gitProvider.updateTeam(orgLogin, own.slug, { name: trimmedName });
  } catch (error: unknown) {
    if (gitOrganization.provider !== 'GITHUB' || providerStatus(error) !== 422) throw error;
    const specificName = classSpecificTeamName(trimmedName, classroom.slug);
    if (specificName.length > GITHUB_TEAM_NAME_MAX) {
      throw nameUnavailable(trimmedName, specificName, orgLogin, 'too_long');
    }
    const specificSlug = predictTeamSlug(specificName);
    if (isReservedSlug(specificSlug)) {
      throw new TeamServiceError(
        'reserved_name',
        `[team] "${trimmedName}" is reserved for classroom teams`
      );
    }
    await assertSlugFree({
      classroomId,
      slug: specificSlug,
      teamId: team.id,
      currentSlug: team.slug,
    });
    try {
      updated = await gitProvider.updateTeam(orgLogin, own.slug, { name: specificName });
    } catch (retryError: unknown) {
      if (providerStatus(retryError) !== 422) throw retryError;
      throw nameUnavailable(trimmedName, specificName, orgLogin, 'taken');
    }
    classSpecific = true;
  }
  const newSlug = updated.slug;
  // Under the class-specific name the team keeps the name it was given.
  const storedName = classSpecific ? trimmedName : updated.name;

  // GitHub is authoritative for the slug and may not produce the predicted one
  // (it folds punctuation the prediction leaves alone), so BOTH pre-flight
  // checks are repeated here. This runs before the repository cascade and
  // before anything local is written, so a refusal leaves Classmoji untouched
  // — but the provider rename has already happened, so the previous name is
  // put back best-effort first.
  const restoreProviderName = async () => {
    try {
      await gitProvider.updateTeam(orgLogin, newSlug, { name: providerName });
    } catch (error: unknown) {
      console.error(`[team] could not restore the provider name for ${orgLogin}/${newSlug}`, error);
    }
  };
  if (isReservedSlug(newSlug)) {
    await restoreProviderName();
    throw new TeamServiceError(
      'reserved_name',
      `[team] "${trimmedName}" resolves to a reserved team slug`
    );
  }
  try {
    await assertSlugFree({ classroomId, slug: newSlug, teamId: team.id, currentSlug: team.slug });
  } catch (error: unknown) {
    await restoreProviderName();
    throw error;
  }

  // A team repo's name ends with the team's slug (`<repository slug>-<team
  // slug>`, or `<repository slug>-<class slug>-<team slug>`): only that last
  // segment changes, never the same text elsewhere in the name (a repository
  // or class slug that happens to contain it).
  const oldSuffix = `-${team.slug}`;
  const failed: RepoRenameFailure[] = [];
  const succeeded: { id: string; name: string }[] = [];

  const renameQueue = queue<(typeof repositories)[number]>(async repo => {
    if (!repo.name.endsWith(oldSuffix)) {
      return;
    }
    const newRepoName = `${repo.name.slice(0, -oldSuffix.length)}-${newSlug}`;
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
    newName: storedName,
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
    written.previousName !== storedName ||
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
          ...(classSpecific ? { class_specific_name: true } : {}),
        },
      })
    : NO_SERVICE_AUDIT;

  return {
    teamId: team.id,
    newName: storedName,
    newSlug,
    renamedRepos: succeeded.map(r => r.name),
    failed,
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
  const { gitOrganization, orgLogin } = await loadClassroomOrg(classroomId);
  const team = await resolveTeam(classroomId, slugOrId);
  // Made on the first login that reaches the provider, with the slug of the
  // team's own provider team (requireOwnProviderTeam). A team whose provider
  // team is not its own fails the whole call, before anyone is added.
  let gitProvider: ReturnType<typeof getGitProvider> | null = null;
  let providerSlug: string | null = null;
  let mismatch: TeamServiceError | null = null;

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
    if (mismatch) return;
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
      providerSlug ??= (await requireOwnProviderTeam(gitProvider, orgLogin, gitOrganization, team))
        .slug;
      await gitProvider.addTeamMember(orgLogin, providerSlug, canonicalLogin);
      // This call's own row below records the added members.
      const { added } = await teamMembershipService.addMemberToTeam(team, user.id, null);
      if (added) addedUserIds.push(user.id);
      succeeded.push({ login: canonicalLogin });
    } catch (error: unknown) {
      if (error instanceof TeamServiceError && error.code === 'provider_team_mismatch') {
        mismatch = error;
        return;
      }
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
  // Nobody was added: the check runs before the first provider add.
  if (mismatch) throw mismatch;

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
  const { gitOrganization, orgLogin } = await loadClassroomOrg(classroomId);
  const team = await resolveTeam(classroomId, slugOrId);

  const user = await findUserByLogin(login, gitOrganization);
  if (!user) {
    throw new TeamServiceError('user_not_found', `[team] no user with login ${login}`);
  }
  const canonicalLogin = await providerUsername(gitOrganization, user, login);

  // Github no longer has the account: nothing to remove there, only here.
  if (canonicalLogin) {
    const gitProvider = getGitProvider(gitOrganization);
    const own = await requireOwnProviderTeam(gitProvider, orgLogin, gitOrganization, team);
    await gitProvider.removeTeamMember(orgLogin, own.slug, canonicalLogin);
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

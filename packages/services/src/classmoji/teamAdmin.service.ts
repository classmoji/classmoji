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
  gitAccountFilter,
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
import { equalsIgnoringCase } from '@classmoji/database/text-match';

import { getGitProvider } from '../git/index.ts';
import { deleteLocatedRepo, locateProviderRepo, type LocatedRepo } from '../git/deleteRepoById.ts';
import type { GitHubProvider } from '../git/GitHubProvider.ts';
import { sleep } from './sleep.ts';
import {
  studentsWithoutGit,
  repoNamespace,
  scopeGitlabId,
  teamsNamespace,
  titleToIdentifier,
} from '@classmoji/utils';
import { queueTeamSync } from './ltiGradeQueue.ts';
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
    | 'name_refused';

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
  /** The login asked for, or the member's login when asked by id (null: none). */
  login: string | null;
  /** Set when the member was asked for by user id. */
  user_id?: string;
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
   * With the provider delete: the team isn't linked to a Github team (no
   * stored id, or a provider other than Github on its row), so no Github team
   * was deleted.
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
  /** Github was left alone (no Github team to rename): only the name changed. */
  providerSkipped: ProviderSkip | null;
  /** The name given is the one the team has: nothing was changed anywhere. */
  unchanged: boolean;
  audit: ServiceAudit;
}

export interface AddTeamMembersResult {
  /** Each member on the team after this call; `login` is null for one with no git account. */
  succeeded: { login: string | null; user_id: string }[];
  failed: MemberFailure[];
  /** Github was left alone (no Github team to add to): added in Classmoji only. */
  providerSkipped: ProviderSkip | null;
  /** The logins added on Github (a login whose Classmoji write then failed included). */
  providerAdded: string[];
  /**
   * The logins this call put on the team in Classmoji only (not those already
   * on it). All of them when the team had no Github team from the start; the
   * ones after the 404 when its Github team went partway through
   * (`providerAdded` then names those that reached Github before it).
   */
  providerSkippedLogins: string[];
  /**
   * The user ids put on the team in Classmoji only because they have no git
   * account on the classroom's provider (a learner an LMS launch enrolled).
   */
  noGitAccountUserIds: string[];
  audit: ServiceAudit;
}

export interface RemoveTeamMemberResult {
  teamId: string;
  /** The member's login, or null for one with no git account. */
  login: string | null;
  userId: string;
  /** false when no membership row existed (the removal is idempotent). */
  removed: boolean;
  /** Github was left alone (no Github team to remove from): removed in Classmoji only. */
  providerSkipped: ProviderSkip | null;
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

/** A git provider error's HTTP status (404: the resource genuinely is not there). */
const providerStatus = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
};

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
 * The slug of a Classmoji-only team (`studentsWithoutGit`), where no provider derives one:
 * `predictTeamSlug`, then every run of characters other than letters, digits,
 * `_` and `-` folded to one hyphen and the ends trimmed, so the slug is always
 * a single URL path segment (`/teams/:slug/edit`). Empty when the name has no
 * letter or digit at all.
 */
export const localTeamSlug = (name: string): string =>
  predictTeamSlug(name)
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');

/** A Classmoji-only team's slug, refused when the name yields none or a reserved one. */
const requireLocalSlug = (trimmedName: string): string => {
  const slug = localTeamSlug(trimmedName);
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
    if (providerStatus(error) === 404) return;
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

/**
 * Why a team change left Github alone and was made in Classmoji only: the team
 * is not linked to a Github team (`not_own`: no stored id), or its Github team
 * was deleted or can't be reached (`gone`: not found by its id). Every surface
 * says it in `teamProviderSkipReason`'s words (`@classmoji/utils`).
 */
export type ProviderSkip = 'not_own' | 'gone';

/** A Github team as the provider answers it. */
interface ProviderTeam {
  id: number | string;
  slug: string;
  name: string;
}

/** The provider calls the team checks below make. */
interface TeamLookupProvider {
  getTeam: (org: string, slug: string) => Promise<ProviderTeam>;
  getTeamById: (orgId: string, teamId: string) => Promise<ProviderTeam | null>;
}

/**
 * Whether a Classmoji team has a provider team of its own to act on, and under
 * which slug, before anything is done to it or through it.
 *
 * On Github the team is looked up by the id stored on its row in the class's
 * organization (`getTeamById`), so a team renamed on Github is followed and a
 * team of the same name that is not this one is never reached: found is
 * `own` with its current slug and name, which every Github call of the action
 * then uses; a 404 is `gone`; a row with no stored id, or whose `provider` is
 * set to another provider than Github, is `not_own` (it is not linked to a
 * Github team). A Gitlab team is a subgroup of the class's own `teams`
 * subgroup, so its path is the class's: `own` with no lookup. Any other
 * provider throws.
 */
export const checkProviderTeam = async (
  gitProvider: Pick<TeamLookupProvider, 'getTeamById'>,
  gitOrganization: { provider: string; provider_id?: string | null },
  team: { slug: string; provider?: string | null; provider_id?: string | null }
): Promise<ProviderTeamCheck> => {
  if (gitOrganization.provider === 'GITLAB') return { state: 'own', slug: team.slug, name: null };
  if (gitOrganization.provider !== 'GITHUB') {
    throw new Error(`[team] no team check for the provider ${gitOrganization.provider}`);
  }
  if (team.provider && team.provider !== 'GITHUB') return { state: 'not_own' };
  if (!team.provider_id || !/^\d+$/.test(team.provider_id)) return { state: 'not_own' };
  if (!gitOrganization.provider_id) {
    throw new Error('[team] the Github organization has no stored id');
  }
  const found = await gitProvider.getTeamById(gitOrganization.provider_id, team.provider_id);
  return found ? { state: 'own', slug: found.slug, name: found.name } : { state: 'gone' };
};

/**
 * The team rows that hold a Github team id: any with that id whose `provider`
 * is Github or not stored, so one Github team is never two rows' (a Gitlab
 * row's id is a subgroup's, never a Github team's). The name check below and
 * the team link script both read it.
 */
export const holdsGithubTeamId = (providerId: string) => ({
  provider_id: providerId,
  OR: [{ provider: 'GITHUB' as const }, { provider: null }],
});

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

/** A name (or its slug) a team of this classroom already has. */
const nameInClassroom = (): TeamServiceError =>
  new TeamServiceError(
    'name_collision',
    '[team] A team with that name already exists in this classroom.'
  );

/**
 * Refuse a name another team of this classroom already has, compared ignoring
 * letter case (`except`: the team being renamed). Checked beside the slug,
 * since two names can differ in their slugs (Github folds punctuation).
 */
const assertNameFreeInClassroom = async (
  classroomId: string,
  name: string,
  except?: string
): Promise<void> => {
  const row = await getPrisma().team.findFirst({
    where: {
      classroom_id: classroomId,
      name: equalsIgnoringCase(name),
      ...(except ? { id: { not: except } } : {}),
    },
    select: { id: true },
  });
  if (row) throw nameInClassroom();
};

/**
 * Give a team's Github team a name, never one another team of the
 * organization holds: teams are organization-wide, and a team of the same
 * name may be another classroom's (two classes sharing an organization), a
 * team made by hand, or one a delete left on Github. `attempt` makes or
 * renames the Github team under the name it is given and throws Github's
 * refusal with its status.
 *
 * - The usual name (at most `GITHUB_TEAM_NAME_MAX` characters) when no team
 *   holds its slug, on Github or in this classroom.
 * - Held by another team of the organization (found there before, or after
 *   Github answered 422): the class-specific name (`classSpecificTeamName`,
 *   slug `<team slug>-<classroom slug>`), checked first against the reserved
 *   suffixes, this classroom's teams and the organization's.
 * - Held by one of THIS classroom's teams (its row, or the id stored on one):
 *   `name_collision`, the classroom has that team.
 * - A 422 with nobody on the name's slug: Github refused the name for another
 *   reason, `name_refused`, never the class-specific name.
 * - The class-specific name too long or taken too: `name_collision`, saying
 *   so.
 *
 * `self` is the team being named (a rename, or a team with no Github team of
 * its own yet): its own row and Github team do not count as holding a name.
 * Answers what Github returned (its slug is authoritative) and whether the
 * class-specific name was used.
 */
const claimGithubTeamName = async <T extends ProviderTeam>({
  gitProvider,
  orgLogin,
  classroomId,
  classroomSlug,
  name,
  self,
  attempt,
}: {
  gitProvider: TeamLookupProvider;
  orgLogin: string;
  classroomId: string;
  classroomSlug: string;
  name: string;
  self?: { teamId: string; providerId?: string | null };
  attempt: (teamName: string) => Promise<T>;
}): Promise<{ team: T; classSpecific: boolean }> => {
  if (name.length > GITHUB_TEAM_NAME_MAX) {
    throw new TeamServiceError(
      'invalid_name',
      `[team] "${name}" is longer than the ${GITHUB_TEAM_NAME_MAX} characters Github allows for a team name`
    );
  }
  // Github folds punctuation into its slugs, so a name taken there under
  // another spelling can reach this too: the message says both.
  const refused = () =>
    new TeamServiceError(
      'name_refused',
      '[team] That name is taken or not allowed on Github. Choose another name.'
    );
  const takenInClassroom = async (slug: string) => {
    const row = await teamService.findBySlugAndClassroomId(slug, classroomId);
    return Boolean(row && row.id !== self?.teamId);
  };
  /** Who holds a slug in the organization, read from Github. */
  const holderOf = async (slug: string): Promise<'none' | 'self' | 'classroom' | 'other'> => {
    let held: ProviderTeam;
    try {
      held = await gitProvider.getTeam(orgLogin, slug);
    } catch (error: unknown) {
      if (providerStatus(error) === 404) return 'none';
      throw error;
    }
    const id = String(held.id);
    if (self?.providerId && id === self.providerId) return 'self';
    const row = await getPrisma().team.findFirst({
      where: { classroom_id: classroomId, ...holdsGithubTeamId(id) },
      select: { id: true },
    });
    return row ? 'classroom' : 'other';
  };
  /** Github's 422 (the name or its slug is taken, or refused): null. */
  const tryName = async (teamName: string): Promise<T | null> => {
    try {
      return await attempt(teamName);
    } catch (error: unknown) {
      if (providerStatus(error) === 422) return null;
      throw error;
    }
  };

  const usualSlug = predictTeamSlug(name);
  if (await takenInClassroom(usualSlug)) throw nameInClassroom();
  const usualHolder = await holderOf(usualSlug);
  if (usualHolder === 'classroom') throw nameInClassroom();
  if (usualHolder !== 'other') {
    const made = await tryName(name);
    if (made) return { team: made, classSpecific: false };
    // Refused: who holds the name now decides what it was.
    const after = await holderOf(usualSlug);
    if (after === 'classroom') throw nameInClassroom();
    if (after !== 'other') throw refused();
  }

  const specificName = classSpecificTeamName(name, classroomSlug);
  if (specificName.length > GITHUB_TEAM_NAME_MAX) {
    throw nameUnavailable(name, specificName, orgLogin, 'too_long');
  }
  const specificSlug = predictTeamSlug(specificName);
  if (isReservedSlug(specificSlug)) {
    throw new TeamServiceError('reserved_name', `[team] "${name}" is reserved for classroom teams`);
  }
  if (await takenInClassroom(specificSlug)) throw nameInClassroom();
  const specificHolder = await holderOf(specificSlug);
  if (specificHolder === 'classroom') throw nameInClassroom();
  if (specificHolder === 'other') throw nameUnavailable(name, specificName, orgLogin, 'taken');
  const made = await tryName(specificName);
  if (made) return { team: made, classSpecific: true };
  const after = await holderOf(specificSlug);
  if (after === 'classroom') throw nameInClassroom();
  if (after === 'other') throw nameUnavailable(name, specificName, orgLogin, 'taken');
  throw refused();
};

/**
 * Make the Github team of a new team of this classroom, never taking one the
 * organization already has (`claimGithubTeamName`: the usual name, or the
 * class-specific one when another team holds it).
 *
 * Answers the team Github made (its slug is authoritative) and whether the
 * class-specific name was used. The caller checks the slug again, writes the
 * row, and may delete the team on a failure: it is always one this call made.
 */
const createGithubTeam = ({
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
}): Promise<{
  team: { id: number; slug: string; name: string };
  classSpecific: boolean;
}> =>
  claimGithubTeamName({
    gitProvider,
    orgLogin,
    classroomId,
    classroomSlug,
    name,
    attempt: teamName => gitProvider.createTeam(orgLogin, teamName),
  });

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
    // Where students have no git account, teams are rows only: nothing here
    // reaches a provider.
    localOnly: studentsWithoutGit(classroom),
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
  // The username on the classroom's own Gitlab server: one on another server
  // may belong to someone else here.
  const account = await getPrisma().account.findFirst({
    where: { user_id: user.id, ...gitAccountFilter(gitOrganization), username: { not: null } },
    select: { username: true },
  });
  const username = account?.username;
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

const TEAM_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Resolve a team by slug OR id, ALWAYS scoped to the classroom. Every mutation
 * starts here, which is what keeps a caller from naming a team in a classroom
 * they were not authorized for (or a classroom team with no local row). A name
 * that is one team's slug and another's id names neither.
 */
const resolveTeam = async (classroomId: string, slugOrId: string) => {
  const named = {
    classroom_id: classroomId,
    OR: [{ slug: slugOrId }, { id: slugOrId }],
  };
  const team = await getPrisma().team.findFirst({ where: named });
  // Only a value shaped like an id can be both.
  const other =
    team && TEAM_ID.test(slugOrId)
      ? await getPrisma().team.findFirst({ where: { ...named, NOT: { id: team.id } } })
      : null;
  if (!team || other) {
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
 * Order matters: the name is validated, checked against this classroom's
 * teams' names (ignoring case), and the predicted slug is checked against the
 * reserved classroom-team suffixes and this classroom's teams BEFORE anything
 * is created, so a rejected request usually never reaches the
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
  const { classroom, gitOrganization, orgLogin, localOnly } = await loadClassroomOrg(classroomId);
  const isGitHub = gitOrganization.provider === 'GITHUB';

  const predictedSlug = localOnly ? requireLocalSlug(trimmedName) : predictTeamSlug(trimmedName);
  if (isReservedSlug(predictedSlug)) {
    throw new TeamServiceError(
      'reserved_name',
      `[team] "${trimmedName}" is reserved for classroom teams`
    );
  }
  await assertNameFreeInClassroom(classroomId, trimmedName);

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

  if (localOnly) {
    return createLocalTeam({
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
        `[team] A subgroup named "${trimmedName}" already exists in this Gitlab group. Choose another name.`
      );
    } catch (error: unknown) {
      if (error instanceof TeamServiceError) throw error;
      if (providerStatus(error) !== 404) throw error;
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
    throw nameInClassroom();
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
      throw nameInClassroom();
    }
    await rollbackProviderTeam(gitProvider, orgLogin, authoritativeSlug);
    throw error;
  }

  return recordCreated({ classroomId, team, validTagIds, tagsFailed, actor, classSpecific });
};

/** The TEAMS / CREATE row of a made team, and the create's answer. */
const recordCreated = async ({
  classroomId,
  team,
  validTagIds,
  tagsFailed,
  actor,
  classSpecific = false,
}: {
  classroomId: string;
  team: { id: string; name: string; slug: string; is_visible: boolean };
  validTagIds: string[];
  tagsFailed: TagFailure[];
  actor: AuditActor | null;
  /** The team took the class-specific Github name (never for a Classmoji-only team). */
  classSpecific?: boolean;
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

export interface CreateStudentTeamResult {
  team: TeamSummary;
  /** Its Github team took the class-specific name. */
  classSpecific: boolean;
  audit: ServiceAudit;
}

/**
 * A team a student forms for themselves (the self-formed team page of a
 * group repository), with them as its first member and the repository's tag.
 * The caller's own gate decides who may; this makes the provider team and the
 * row.
 *
 * The provider team is named after the name's identifier
 * (`titleToIdentifier`); the row keeps the name given. That identifier is
 * refused when it is empty, reserved, or a team of this classroom already has
 * it, and the name when a team of this classroom has it (ignoring case). On
 * Github the team is made by `createGithubTeam` (never an existing team
 * of the organization; a name another team holds gets the class-specific
 * name); on Gitlab it is a subgroup of the class's own `teams` subgroup. The
 * slug the provider returns is checked again (reserved, or another team of the
 * classroom), and on a refusal or a failed write the Github team just made is
 * deleted again (a Gitlab create may have taken a subgroup of the class's
 * own, which stays). A write that loses to another request on the same slug
 * is `name_collision`.
 *
 * Recorded for `actor` by `team.createWithMembershipAndTag` (TEAMS / CREATE,
 * with the member's `user_id` and, under the class-specific name,
 * `class_specific_name: true`).
 */
export const createStudentTeam = async ({
  classroomId,
  name,
  userId,
  tagId,
  actor,
}: {
  classroomId: string;
  name: string;
  userId: string;
  tagId: string;
  actor: AuditActor | null;
}): Promise<CreateStudentTeamResult> => {
  const trimmedName = requireName(name);
  const { classroom, gitOrganization, orgLogin } = await loadClassroomOrg(classroomId);
  const provider = gitOrganization.provider;
  if (provider !== 'GITHUB' && provider !== 'GITLAB') {
    throw new TeamServiceError(
      'provider_unsupported',
      '[team] teams are only supported for Github and Gitlab'
    );
  }
  const notAvailable = () =>
    new TeamServiceError('reserved_name', '[team] that team name is not available.');

  // `{classroom-slug}-students` / `-assistants` name the classroom's own
  // membership teams, which have no Team row and are never reachable here.
  const teamSlug = titleToIdentifier(trimmedName);
  if (!teamSlug || isReservedSlug(teamSlug)) throw notAvailable();
  await assertNameFreeInClassroom(classroomId, trimmedName);
  if (await teamService.findBySlugAndClassroomId(teamSlug, classroomId)) throw nameInClassroom();

  const gitProvider = getGitProvider(gitOrganization);
  let providerTeam: { id: number; slug: string; name: string };
  let classSpecific = false;
  if (provider === 'GITHUB') {
    ({ team: providerTeam, classSpecific } = await createGithubTeam({
      gitProvider,
      orgLogin,
      classroomId,
      classroomSlug: classroom.slug,
      name: teamSlug,
    }));
  } else {
    providerTeam = await gitProvider.createTeam(orgLogin, teamSlug);
  }

  const slug = providerTeam.slug;
  const rollback = async () => {
    if (provider === 'GITHUB') await rollbackProviderTeam(gitProvider, orgLogin, slug);
  };
  if (isReservedSlug(slug)) {
    console.error(`[team] refusing to record a team on the slug ${slug} in ${orgLogin}`);
    await rollback();
    throw notAvailable();
  }
  if (slug !== teamSlug && (await teamService.findBySlugAndClassroomId(slug, classroomId))) {
    await rollback();
    throw nameInClassroom();
  }

  let created;
  try {
    created = await teamService.createWithMembershipAndTag(
      {
        name: trimmedName,
        slug,
        classroomId,
        providerId: storedTeamId(gitOrganization, providerTeam.id),
        provider,
        userId,
        tagId,
        classSpecificName: classSpecific,
      },
      actor
    );
  } catch (error: unknown) {
    await rollback();
    // Another request of this classroom took the slug first.
    if (isUniqueViolation(error)) throw nameInClassroom();
    throw error;
  }

  return { team: toSummary(created.team), classSpecific, audit: created.audit };
};

/**
 * createTeam for a Classmoji-only team: the row alone (no provider, no provider
 * id), on the slug `localTeamSlug` derived. The name and tags were checked
 * by the caller; a slug already used in this classroom is `name_collision`,
 * checked first and again by the unique index if two creates race.
 */
const createLocalTeam = async ({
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
 * With `deleteOnProvider`, every team repo is looked up by the id on its row
 * first (`locateProviderRepo`), before anything is deleted, so a bad row or a
 * failed lookup throws with nothing deleted. Then the team's own provider team
 * goes (`checkProviderTeam`, by the id on its row; a team not linked to one,
 * with no stored id, deletes none: `providerTeamLeft`), then each repo still
 * in the class's namespace (never by its stored name, which a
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
  const { gitOrganization, orgLogin, reposParent, localOnly } = await loadClassroomOrg(classroomId);
  const team = await resolveTeam(classroomId, slugOrId);

  const teamWithRepos = await teamService.findByIdWithRepositories(team.id);
  const repositories = teamWithRepos?.git_repos ?? [];
  const deletedRepoNames = repositories
    .slice(0, MAX_REPORTED_REPO_NAMES)
    .map((repo: { name: string }) => repo.name);

  let removedFromProvider = false;
  // Built on first use: a Classmoji-only team asks nothing of a provider.
  let builtProvider: ReturnType<typeof getGitProvider> | undefined;
  const provider = () => (builtProvider ??= getGitProvider(gitOrganization));
  let providerTeamLeft = false;
  let providerReposDeleted = 0;
  const providerReposLeft: Partial<Record<RepoDeleteSkip, number>> = {};
  let step: 'provider_repo_delete' | 'local_delete' = 'provider_repo_delete';
  let reposReached = 0;
  const located: Array<{ providerId: string; located: LocatedRepo }> = [];
  const locate = (providerId: string) =>
    locateProviderRepo({
      gitProvider: provider(),
      gitOrganization,
      providerId,
      namespace: reposParent,
      namespaceId: gitOrganization.provider === 'GITHUB' ? gitOrganization.provider_id : null,
    });
  // A Classmoji-only team has no provider team or repositories to remove.
  if (deleteOnProvider && !localOnly) {
    // Every lookup before any delete: a bad row or a failed lookup throws
    // with the team and every repo still in place.
    for (const repo of repositories as Array<{ provider_id: string }>) {
      located.push({ providerId: repo.provider_id, located: await locate(repo.provider_id) });
    }

    // Only the team's own provider team goes, found by the id on its row
    // under its current slug; a team with no stored id has none to delete.
    const own = await checkProviderTeam(provider(), gitOrganization, team);
    providerTeamLeft = own.state === 'not_own';
    if (own.state === 'own') {
      removedFromProvider = true;
      try {
        await provider().deleteTeam(orgLogin, own.slug);
      } catch (error: unknown) {
        if (providerStatus(error) !== 404) throw error;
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
        gitProvider: provider(),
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
 * The name the team already has is a no-op (`unchanged`): no Github call, no
 * repository rename, no row. The local collision checks run against the name
 * (another team of this classroom having it, ignoring case) and the PREDICTED
 * slug before the provider rename, so a name already taken in this classroom
 * is refused while the provider team is still untouched. GitHub derives the real slug, so the check
 * is repeated against the slug it returns. Only the team's own provider team is
 * renamed (`checkProviderTeam`, by the id on its row), and a name another team
 * of the Github organization holds gets the class-specific one
 * (`claimGithubTeamName`, as a create).
 *
 * A team with no Github team to rename (not linked: no stored id; or deleted
 * there) is renamed in Classmoji only: its name changes, its slug and its
 * repositories' names stay, and `providerSkipped` says why.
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
 * changed) and the names of the `failed_repos`, plus `class_specific_name:
 * true` under the class-specific name and `provider_skipped` when Github was
 * left alone. A rename to the name the team already has writes no row.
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
  const { classroom, gitOrganization, orgLogin, reposParent, localOnly } =
    await loadClassroomOrg(classroomId);

  if (localOnly) {
    return renameLocalTeam({ classroomId, slugOrId, trimmedName, actor });
  }

  if (gitOrganization.provider !== 'GITHUB' && gitOrganization.provider !== 'GITLAB') {
    throw new TeamServiceError(
      'provider_unsupported',
      '[team] renaming a team is only supported for Github and Gitlab'
    );
  }

  const team = await resolveTeam(classroomId, slugOrId);

  // The name it already has: nothing is done, on Github or here, even when
  // its usual Github name has come free since.
  if (trimmedName === team.name) {
    return {
      teamId: team.id,
      newName: team.name,
      newSlug: team.slug,
      renamedRepos: [],
      failed: [],
      providerSkipped: null,
      unchanged: true,
      audit: NO_SERVICE_AUDIT,
    };
  }

  const predictedSlug = predictTeamSlug(trimmedName);
  if (isReservedSlug(predictedSlug)) {
    throw new TeamServiceError(
      'reserved_name',
      `[team] "${trimmedName}" is reserved for classroom teams`
    );
  }

  // Pre-flight collision checks against the name and the predicted slug. The
  // provider rename has no rollback, so the local conflict has to be caught
  // before it runs.
  await assertNameFreeInClassroom(classroomId, trimmedName, team.id);
  await assertSlugFree({
    classroomId,
    slug: predictedSlug,
    teamId: team.id,
    currentSlug: team.slug,
  });

  const gitProvider = getGitProvider(gitOrganization);
  // Only the team's own provider team is renamed (checkProviderTeam, by the
  // id on its row), and its name there now is what a refusal below puts back.
  const own = await checkProviderTeam(gitProvider, gitOrganization, team);
  if (own.state !== 'own') {
    // No Github team to rename (not linked, or deleted there): the name
    // changes in Classmoji only. The slug and the repository names stay, since
    // only Github can say what slug a name gets.
    const written = await teamService.renameAndRepos({
      teamId: team.id,
      newName: trimmedName,
      newSlug: team.slug,
      repoRenames: [],
    });
    const audit =
      written.previousName !== trimmedName
        ? await recordForActor(actor, {
            classroomId,
            resourceType: 'TEAMS',
            resourceId: team.id,
            action: 'UPDATE',
            data: {
              team_id: team.id,
              new_slug: team.slug,
              previous_slug: written.previousSlug,
              renamed_repos: 0,
              failed_repos: [],
              provider_skipped: own.state,
            },
          })
        : NO_SERVICE_AUDIT;
    return {
      teamId: team.id,
      newName: trimmedName,
      newSlug: team.slug,
      renamedRepos: [],
      failed: [],
      providerSkipped: own.state,
      unchanged: false,
      audit,
    };
  }
  const providerName = own.name ?? team.name;

  const teamWithRepos = await teamService.findByIdWithRepositories(team.id);
  const repositories = teamWithRepos?.git_repos ?? [];

  // On Github a name another team of the organization holds gets the
  // class-specific one (claimGithubTeamName, as a create does): renaming
  // never takes over another team.
  let updated: { id: number | string; slug: string; name: string };
  let classSpecific = false;
  if (gitOrganization.provider === 'GITHUB') {
    ({ team: updated, classSpecific } = await claimGithubTeamName({
      gitProvider,
      orgLogin,
      classroomId,
      classroomSlug: classroom.slug,
      name: trimmedName,
      self: { teamId: team.id, providerId: team.provider_id },
      attempt: teamName => gitProvider.updateTeam(orgLogin, own.slug, { name: teamName }),
    }));
  } else {
    updated = await gitProvider.updateTeam(orgLogin, own.slug, {
      name: trimmedName,
    });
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
    providerSkipped: null,
    unchanged: false,
    audit,
  };
};

/**
 * renameTeam for a Classmoji-only team: the row's name and slug only (its slug
 * from `localTeamSlug`). Such a classroom has no repositories, so nothing
 * cascades. Recorded like renameTeam, with `renamed_repos: 0` and no
 * `failed_repos`; a rename that changes nothing writes no row.
 */
const renameLocalTeam = async ({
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
  const newSlug = requireLocalSlug(trimmedName);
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
    providerSkipped: null,
    unchanged: !changed,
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
  if (existing && existing.id !== teamId) throw nameInClassroom();
};

/**
 * Add members to a team by login or by user id, sequentially and throttled.
 *
 * A member named by id (`userIds`) must be a member of this classroom; one
 * with a git account on the classroom's provider is added on the provider as
 * a login is, and one without (a learner an LMS launch enrolled) is put on
 * the team in Classmoji only, with no provider call (`noGitAccountUserIds`).
 *
 * Every login is reported: an unknown user (`not_found`), a user who is not a
 * member of this classroom (`invalid`, no provider call), a provider rejection
 * or a failed membership write lands in `failed` with its reason and the
 * remaining logins still run. The route used to let the whole queue die on the first bad login
 * and still report success. The local write is an upsert, so re-adding an
 * existing member is a no-op rather than an error.
 *
 * Members are added on the team's own provider team (`checkProviderTeam`, by
 * the id on its row, under its current slug). A team with none (not linked,
 * or deleted on Github) gets its members in Classmoji only, and
 * `providerSkipped` says why. An add that answers 404 has the team checked
 * again, once per call: found under a new slug, the add is made there and the
 * rest follow it; gone, that login and the rest are added in Classmoji only;
 * found under the same slug, the 404 was the login's and it fails alone.
 * `providerAdded` and `providerSkippedLogins` say which logins reached Github.
 *
 * Recorded for `actor` when at least one membership was created: ONE TEAMS /
 * UPDATE row on the team, with `team_id`, `slug`, the `succeeded` and
 * `failed` logins (as team_members_add recorded them), the `user_ids` of
 * the members this call added and, when Github was left alone,
 * `provider_skipped`; when its Github team went partway through, after some
 * logins reached it, also the `provider_skipped_user_ids` of the members it
 * added in Classmoji only. Nobody added (every login failed, or each was already on the team):
 * no row.
 */
export const addTeamMembers = async ({
  classroomId,
  slugOrId,
  logins = [],
  userIds = [],
  actor,
}: {
  classroomId: string;
  slugOrId: string;
  logins?: string[];
  userIds?: string[];
  actor: AuditActor | null;
}): Promise<AddTeamMembersResult> => {
  const { gitOrganization, orgLogin, localOnly } = await loadClassroomOrg(classroomId);
  const team = await resolveTeam(classroomId, slugOrId);
  // The provider is made, and the team's provider team checked, on the first
  // login that reaches the provider; checked again once if an add answers 404
  // (the team renamed or deleted on Github mid-batch).
  const github: {
    provider: ReturnType<typeof getGitProvider> | null;
    check: ProviderTeamCheck | null;
    rechecked: boolean;
  } = { provider: null, check: null, rechecked: false };
  const providerTeam = async (): Promise<ProviderTeamCheck> => {
    github.provider ??= getGitProvider(gitOrganization);
    github.check = await checkProviderTeam(github.provider, gitOrganization, team);
    return github.check;
  };
  /**
   * Add the login on the team's own provider team; nothing when it has none.
   * Answers whether the login reached Github.
   */
  const addOnProvider = async (canonicalLogin: string): Promise<boolean> => {
    const check = github.check ?? (await providerTeam());
    if (check.state !== 'own') return false;
    const provider = github.provider ?? getGitProvider(gitOrganization);
    try {
      await provider.addTeamMember(orgLogin, check.slug, canonicalLogin);
    } catch (error: unknown) {
      if (providerStatus(error) !== 404 || github.rechecked) throw error;
      github.rechecked = true;
      const now = await providerTeam();
      // Deleted on Github: this login and the rest are added in Classmoji only.
      if (now.state !== 'own') return false;
      // Still there under the same slug: the 404 was about the login.
      if (now.slug === check.slug) throw error;
      await provider.addTeamMember(orgLogin, now.slug, canonicalLogin);
    }
    return true;
  };

  // Only members of this classroom (any role, any invite state) join its
  // teams; anyone else is reported `invalid` before any provider call. Only
  // the memberships of the users asked are read (the ids named, in one read;
  // a login's user once it is found), never the whole classroom's: a team
  // set's run adds team after team.
  const memberIds = new Set<string>();
  const readMemberships = async (ids: string[]) => {
    if (ids.length === 0) return;
    const rows = await getPrisma().classroomMembership.findMany({
      where: { classroom_id: classroomId, user_id: { in: ids } },
      select: { user_id: true },
    });
    for (const row of rows) if (ids.includes(row.user_id)) memberIds.add(row.user_id);
  };
  await readMemberships([...new Set(userIds)]);

  const succeeded: { login: string | null; user_id: string }[] = [];
  const failed: MemberFailure[] = [];
  const addedUserIds: string[] = [];
  const providerAdded: string[] = [];
  const providerSkippedLogins: string[] = [];
  const providerSkippedUserIds: string[] = [];
  const noGitAccountUserIds: string[] = [];

  type Requested = { login: string } | { userId: string };
  const membersQueue = queue<Requested>(async requested => {
    const byId = 'userId' in requested;
    let login: string | null = byId ? null : requested.login;
    let touchedProvider = false;
    if (localOnly) {
      // A Classmoji-only team: only the row is written, and nothing waits on a
      // provider. A login here is a member's user id or their one username
      // among this classroom's members.
      const named = byId ? { user_id: requested.userId } : {};
      try {
        const user = await findLocalMember(classroomId, byId ? requested.userId : requested.login);
        if (!user) {
          failed.push({ login, ...named, error: byId ? 'invalid' : 'not_found' });
          return;
        }
        const { added } = await teamMembershipService.addMemberToTeam(team, user.id, null);
        if (added) addedUserIds.push(user.id);
        succeeded.push({ login: byId ? null : (user.login ?? user.id), user_id: user.id });
      } catch (error: unknown) {
        failed.push({
          login,
          ...named,
          error: failureReason(
            `add ${login ?? 'a member'} to team ${team.slug}`,
            error,
            'db_error'
          ),
        });
      }
      return;
    }
    try {
      // A member named by id is checked against the classroom before any read
      // of the user, so an id from elsewhere costs no query and no provider call.
      if (byId && !memberIds.has(requested.userId)) {
        failed.push({ login: null, user_id: requested.userId, error: 'invalid' });
        return;
      }
      const user = byId
        ? await findUserById(requested.userId, gitOrganization)
        : await findUserByLogin(requested.login, gitOrganization);
      if (!user) {
        failed.push({ login, ...(byId ? { user_id: requested.userId } : {}), error: 'not_found' });
        return;
      }
      if (!byId && !memberIds.has(user.id)) await readMemberships([user.id]);
      if (!memberIds.has(user.id)) {
        failed.push({ login, error: 'invalid' });
        return;
      }
      if (byId) login = user.login;
      if (byId && !user.login) {
        // No git account on the classroom's provider: Classmoji only, no provider call.
        const { added } = await teamMembershipService.addMemberToTeam(team, user.id, null);
        if (added) {
          addedUserIds.push(user.id);
          noGitAccountUserIds.push(user.id);
        }
        succeeded.push({ login: null, user_id: user.id });
        return;
      }
      touchedProvider = true;
      const canonicalLogin = await providerUsername(gitOrganization, user, login ?? '');
      if (!canonicalLogin) {
        failed.push({ login, ...(byId ? { user_id: user.id } : {}), error: 'not_found' });
        return;
      }
      const reached = await addOnProvider(canonicalLogin);
      if (reached) providerAdded.push(canonicalLogin);
      // This call's own row below records the added members.
      const { added } = await teamMembershipService.addMemberToTeam(team, user.id, null);
      if (added) addedUserIds.push(user.id);
      succeeded.push({ login: canonicalLogin, user_id: user.id });
      // Only a member this call put on the team was "added in Classmoji only".
      if (added && !reached) {
        providerSkippedLogins.push(canonicalLogin);
        providerSkippedUserIds.push(user.id);
      }
    } catch (error: unknown) {
      touchedProvider = true;
      failed.push({
        login,
        ...(byId ? { user_id: requested.userId } : {}),
        error: failureReason(
          `add ${login ?? 'a member'} to team ${team.slug}`,
          error,
          'provider_error'
        ),
      });
    } finally {
      // The throttle spaces provider calls: a member named by id who needed
      // none (no git account, or not in this classroom) waits for nothing.
      if (!byId || touchedProvider) await sleep(PROVIDER_THROTTLE_MS);
    }
  }, 1);

  const requested: Requested[] = [
    ...logins.map(login => ({ login })),
    ...[...new Set(userIds)].map(userId => ({ userId })),
  ];
  if (requested.length > 0) {
    membersQueue.push(requested);
    await membersQueue.drain();
  }
  const providerSkipped = github.check && github.check.state !== 'own' ? github.check.state : null;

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
            succeeded: succeeded.flatMap(s => (s.login ? [s.login] : [])),
            failed: failed.flatMap(f => (f.login ? [f.login] : [])),
            ...(failed.some(f => f.user_id)
              ? { failed_user_ids: failed.flatMap(f => (f.user_id ? [f.user_id] : [])) }
              : {}),
            user_ids: addedUserIds,
            ...(noGitAccountUserIds.length > 0
              ? { no_git_account_user_ids: noGitAccountUserIds }
              : {}),
            ...(providerSkipped ? { provider_skipped: providerSkipped } : {}),
            ...(providerSkipped && providerAdded.length > 0
              ? { provider_skipped_user_ids: providerSkippedUserIds }
              : {}),
          },
        })
      : NO_SERVICE_AUDIT;

  return {
    succeeded,
    failed,
    providerSkipped,
    providerAdded,
    providerSkippedLogins,
    noGitAccountUserIds,
    audit,
  };
};

/**
 * Remove one member from a team, named by login or by user id. A member named
 * by id must be in this classroom or on this team; one with no git account on
 * the classroom's provider leaves in Classmoji only, with no provider call.
 *
 * Both the team AND the user are resolved before the provider call — the route
 * used to fire the provider removal and only then blow up on a login that named
 * nobody. The local removal is a deleteMany, so a membership row that is already
 * gone is not an error.
 *
 * The member leaves the team's own provider team (`checkProviderTeam`, by the
 * id on its row). A team with none (not linked, or deleted on Github) loses
 * the member in Classmoji only, and `providerSkipped` says why.
 *
 * Recorded for `actor` when a membership was removed, or when the provider
 * removal ran: TEAMS / UPDATE on the team, with `team_id`, `login`, `removed`
 * (whether a local membership row went), the member's `user_id` and, when
 * Github was left alone, `provider_skipped`. No provider removal and no
 * membership row to remove: no row.
 */
export const removeTeamMember = async ({
  classroomId,
  slugOrId,
  login,
  userId,
  actor,
}: {
  classroomId: string;
  slugOrId: string;
  /** The member, by login or (`userId`) by user id: exactly one. */
  login?: string;
  userId?: string;
  actor: AuditActor | null;
}): Promise<RemoveTeamMemberResult> => {
  const { gitOrganization, orgLogin, localOnly } = await loadClassroomOrg(classroomId);
  const team = await resolveTeam(classroomId, slugOrId);

  if (localOnly) {
    return removeLocalTeamMember({ classroomId, team, login, userId, actor });
  }

  // By id: only someone in this classroom (any role) or on this team, so an
  // id from elsewhere reaches neither the provider nor a write.
  const reachable =
    userId === undefined ||
    (await getPrisma().classroomMembership.findFirst({
      where: { classroom_id: classroomId, user_id: userId },
      select: { id: true },
    })) !== null ||
    (await getPrisma().teamMembership.findFirst({
      where: { team_id: team.id, user_id: userId },
      select: { id: true },
    })) !== null;
  const user = !reachable
    ? null
    : userId !== undefined
      ? await findUserById(userId, gitOrganization)
      : await findUserByLogin(login ?? '', gitOrganization);
  if (!user) {
    throw new TeamServiceError(
      'user_not_found',
      userId !== undefined ? '[team] no such member' : `[team] no user with login ${login}`
    );
  }
  // A member with no git account on the classroom's provider (named by id)
  // was never on the provider team: removed in Classmoji only.
  const canonicalLogin =
    userId !== undefined && !user.login
      ? null
      : await providerUsername(gitOrganization, user, login ?? user.login ?? '');

  // Github no longer has the account: nothing to remove there, only here.
  let providerRemoved = false;
  let providerSkipped: ProviderSkip | null = null;
  if (canonicalLogin) {
    const gitProvider = getGitProvider(gitOrganization);
    const own = await checkProviderTeam(gitProvider, gitOrganization, team);
    if (own.state === 'own') {
      await gitProvider.removeTeamMember(orgLogin, own.slug, canonicalLogin);
      providerRemoved = true;
    } else {
      providerSkipped = own.state;
    }
  }

  // This call's own row below records the removal.
  const { count } = await teamMembershipService.removeMemberFromTeam(team, user.id, null);
  const recordedLogin = canonicalLogin ?? login ?? user.login ?? null;

  // The provider removal is a change of its own, whether or not a local row went.
  const audit =
    count > 0 || providerRemoved
      ? await recordForActor(actor, {
          classroomId,
          resourceType: 'TEAMS',
          resourceId: team.id,
          action: 'UPDATE',
          data: {
            team_id: team.id,
            login: recordedLogin,
            removed: count > 0,
            user_id: user.id,
            ...(providerSkipped ? { provider_skipped: providerSkipped } : {}),
          },
        })
      : NO_SERVICE_AUDIT;

  return {
    teamId: team.id,
    login: recordedLogin,
    userId: user.id,
    removed: count > 0,
    providerSkipped,
    audit,
  };
};

/**
 * removeTeamMember for a Classmoji-only team: the membership row only. The
 * member is named by user id (or their one username among this classroom's
 * members); anyone else is `user_not_found`. Recorded like removeTeamMember
 * when a row went; nothing removed, no row.
 */
const removeLocalTeamMember = async ({
  classroomId,
  team,
  login,
  userId,
  actor,
}: {
  classroomId: string;
  team: { id: string; slug: string; classroom_id: string };
  login?: string;
  userId?: string;
  actor: AuditActor | null;
}): Promise<RemoveTeamMemberResult> => {
  const user =
    (await findLocalMember(classroomId, userId ?? login ?? '')) ??
    // Named by id, also someone still on this team who has left the classroom.
    (userId !== undefined && (await teamMembershipService.isTeamMember(team.id, userId))
      ? { id: userId, login: null }
      : null);
  if (!user) {
    throw new TeamServiceError('user_not_found', '[team] no such member in this classroom');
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
  return {
    teamId: team.id,
    login: recordedLogin,
    userId: user.id,
    removed: count > 0,
    providerSkipped: null,
    audit,
  };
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
  // A tag names the teams a team hand-in is for.
  if (attached.length > 0) await queueTeamSync(team.id);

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
  await queueTeamSync(removed.teamId);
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
 * A user by id, with their username on the classroom's git server (null: no
 * account there). On a self-managed Gitlab that is the account on that server
 * only: a username from another server may belong to someone else here.
 */
const findUserById = async (
  userId: string,
  scope: GitUsernameScope
): Promise<{ id: string; login: string | null } | null> => {
  const user = await getPrisma().user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      accounts: {
        where: { ...gitAccountFilter(scope), username: { not: null } },
        select: { username: true },
        take: 1,
      },
    },
  });
  return user ? { id: user.id, login: user.accounts[0]?.username ?? null } : null;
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
 * which is how a student with no git account is named (`memberPathKey`), or else
 * by a Github or Gitlab username that exactly one of its members holds. Never
 * anyone outside the classroom. `login` is their username when the match was
 * by username, else null.
 */
const findLocalMember = async (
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
        some: { username: equalsIgnoringCase(trimmed) },
      },
    },
    select: { id: true },
    take: 2,
  });
  return byUsername.length === 1 ? { id: byUsername[0]!.id, login: trimmed } : null;
};

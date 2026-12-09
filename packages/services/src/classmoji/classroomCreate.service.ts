/**
 * Creating a classroom, on Github or on Gitlab, with an optional class-to-class
 * import and the Free plan's "Archive X and continue": the sequence the web's
 * create wizard runs (apps/webapp `_user.create-classroom/action.ts`), for any
 * caller that has the acting user's own credentials.
 *
 * A third entry point, `createNative`, makes a classroom with no git host at
 * all (`nativeClassroom.ts` in @classmoji/utils).
 *
 * Two git entry points, not one with a provider switch: the checks run in a
 * different order on each provider, the Gitlab one records its group before
 * it can refuse the slug, and several refusals are worded differently.
 *
 * Every read and write is scoped by what the caller's own credentials prove:
 * a Github organization only from a Github organization row, and only once
 * Github says the user administers it (with the user's own token), a Gitlab
 * group only from the groups the user's own Gitlab connection administers, a
 * class to archive only from the user's own active classes, an import source
 * only where the user owns or teaches.
 *
 * Who did it is the `actor` (the creator, OWNER of the new classroom, with the
 * tool naming the create): the CLASSROOM / CREATE row is written for them (its
 * result is a created outcome's `audit`), the import's rows for them under
 * `tools.import`, and the archive swap's under `tools.archiveAndContinue`. The
 * caller names the tools; nothing here does.
 */
import getPrisma from '@classmoji/database';
import {
  canonicalTimeZone,
  defaultContentRepoName,
  GITLAB_PROJECTS_SUBGROUP,
  NATIVE_PROVIDER,
  nativeOrgLogin,
  nativeOrgProviderId,
  GITLAB_TEAMS_SUBGROUP,
  sanitizeRepoName,
  scopeGitlabId,
  type ImportTargetOrganization,
} from '@classmoji/utils';
import {
  ensureClassroomTeam,
  getGitProvider,
  GitHubProvider,
  GitLabProvider,
} from '../git/index.ts';
import { readOrganizationAdmin } from '../git/githubOrgAdmin.ts';
import {
  addServiceAudit,
  NO_SERVICE_AUDIT,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';
import { pickContentNamespace } from './classroomContentNamespace.ts';
import {
  finishArchiveAndContinue,
  gateClassroomCreate,
  type CreateGate,
} from './classroomCreateGate.ts';
import * as classroomImportService from './classroomImport.service.ts';
import * as classroomLifecycleService from './classroomLifecycle.service.ts';
import * as classroomService from './classroom.service.ts';
import {
  ClassroomSlugUnavailableError,
  classroomSlugCandidates,
  createWithUniqueClassroomSlug,
} from './classroomSlug.ts';
import * as gitlabConnectionService from './gitlabConnection.service.ts';
import * as gitlabInstanceService from './gitlabInstance.service.ts';
import * as gitOrganizationService from './gitOrganization.service.ts';
import * as pageService from './page.service.ts';
import type { ActiveClassroomSummary } from './planOwner.service.ts';
import * as userService from './user.service.ts';
import { CREATOR_ROLES_AUDIT, creatorMembershipRows } from './classroomStudents.ts';

/** Why a create was refused: one code per distinct refusal, in the order they are listed. */
export const CREATE_REFUSAL_REASONS = [
  // Both providers
  'name_required',
  'import_refused',
  'active_class_limit',
  'not_active_class',
  'empty_slug',
  'slug_taken',
  // Github
  'no_github_token',
  'user_not_found',
  'git_org_not_found',
  'not_org_admin',
  'org_admin_check_failed',
  'github_app_not_connected',
  'github_org_renamed',
  'github_rate_limited',
  'content_repo_taken',
  'content_repo_exists',
  'content_repo_race',
  // Gitlab
  'gitlab_group_required',
  'gitlab_not_connected',
  'gitlab_unreachable',
  'not_group_admin',
  'gitlab_subgroup_exists',
  'gitlab_subgroup_failed',
] as const;

/** Why a create was refused (`CREATE_REFUSAL_REASONS`). */
export type CreateRefusalReason = (typeof CREATE_REFUSAL_REASONS)[number];

export type CreateOutcome =
  | {
      ok: true;
      /** The classroom made; `slug` is the one that won the slug retry. */
      classroom: { id: string; slug: string };
      successMessage: string;
      /** A sentence when "Archive X and continue" could not finish, else null. */
      activationWarning: string | null;
      importJobId: string | null;
      importWarnings: string[];
      /** The source's org or group when this environment could not read it, else null. */
      unreachableSourceOrg: string | null;
      /**
       * The CLASSROOM / CREATE row, the rows the import's `run` wrote and an
       * archive swap's: written, or owed and not written. The background run
       * records its own.
       */
      audit: ServiceAudit;
    }
  | {
      ok: false;
      reason: CreateRefusalReason;
      message: string;
      /** With `active_class_limit`: the creator's classes holding the slot (may be empty). */
      activeClassrooms?: ActiveClassroomSummary[];
    };

/** A refusal of the create, real or dry run. */
export type CreateRefusal = Extract<CreateOutcome, { ok: false }>;

/**
 * What a dry run of the create reports: what the create would make, every
 * value derived on the server from the same checks the create runs.
 */
export interface CreatePlan {
  provider: 'GITHUB' | 'GITLAB';
  /** The Github organization's login, or the Gitlab group's full path. */
  organization: string;
  name: string;
  slug: {
    /** The slug asked for (or made from the name), as the create normalizes it. */
    requested: string;
    /**
     * The first free candidate now, by the rule the create retries down
     * (`classroomSlugCandidates`). Settled only when the classroom is made:
     * another create can take it first.
     */
    likely: string;
  };
  /**
   * The status a successful create answers with: ACTIVE. With "Archive X and
   * continue" the class is made LOCKED and the swap then makes it ACTIVE; only
   * a swap that fails leaves it LOCKED (the create's `activationWarning`).
   */
  status: 'ACTIVE';
  /** Github: the content repository's name. Null on Gitlab. */
  contentRepo: string | null;
  /** Gitlab: the class subgroup's path, from the likely slug. Null on Github. */
  subgroupPath: string | null;
  /** The course's time zone, or null when none was given or it is not one. */
  timeZone: string | null;
  /** The class "Archive X and continue" would archive, or null. */
  archiveClassroomId: string | null;
  checks: {
    /** The user administers the organization or group (asked with their own credentials). */
    organizationAdmin: true;
    /**
     * Github: the app's installation is on the organization row, or the
     * create would reconnect it first (`will_reconnect`: that check can still
     * refuse). Null on Gitlab, where the user's connection stands in for it.
     */
    app: 'installed' | 'will_reconnect' | null;
    /**
     * Github: no repository of that name exists (`available`), or Github could
     * not say (`unverified`, as the create then goes on). Null on Gitlab.
     */
    contentRepo: 'available' | 'unverified' | null;
    /**
     * Gitlab: `path_available` when neither a group nor a project is at the
     * class subgroup's path (two exact reads) and no subgroup in Gitlab's
     * listing of the group has its name: the path is established free, the
     * name is not, as Gitlab does not document that listing as complete.
     * `unverified` when a read failed, the listing was cut off, or a subgroup
     * has the same name, exactly or but for case (Gitlab's documentation
     * states a name clash only for a project transfer). A group or project at
     * the path is refused as the create refuses it. Null on Github.
     */
    subgroup: 'path_available' | 'unverified' | null;
    /** The organization's row exists, or the create would record it. */
    organizationRow: 'exists' | 'made_at_create';
  };
  /** What the import would copy, or null without one. */
  import: classroomImportService.ImportPlan | null;
  /**
   * Every refusal the create can still give after this dry run passed, for
   * this provider and this request (`refusalsStillPossible`, from
   * `REFUSALS_AFTER_DRY_RUN`), in `CREATE_REFUSAL_REASONS` order.
   */
  refusalsStillPossible: CreateRefusalReason[];
}

/**
 * What a passed dry run says of one refusal: `settled` (decided from what the
 * request sends, so the create decides it the same way), or still possible
 * in the create, `always` or only when the request has an import or names a
 * class to archive.
 */
export type RefusalAfterDryRun =
  | { settled: string }
  | { stillPossible: 'always' | 'with_import' | 'with_archive'; why: string };

const NOT_GITHUB = { settled: 'not a Github refusal' } as const;
const NOT_GITLAB = { settled: 'not a Gitlab refusal' } as const;

/**
 * Every create refusal, per provider, after a dry run passed. The create
 * reads again everything it checks against the database or the provider, so
 * each of those is still possible: the reads can answer differently a moment
 * later. Only what follows from the request alone is settled.
 */
export const REFUSALS_AFTER_DRY_RUN: Record<
  CreateRefusalReason,
  Record<CreatePlan['provider'], RefusalAfterDryRun>
> = {
  name_required: {
    GITHUB: { settled: 'the name the request sends, refused when not non-empty text' },
    GITLAB: { settled: 'the name the request sends, refused when not non-empty text' },
  },
  import_refused: {
    GITHUB: { stillPossible: 'with_import', why: 'the source membership or the source can go' },
    GITLAB: { stillPossible: 'with_import', why: 'the source membership or the source can go' },
  },
  active_class_limit: {
    GITHUB: { stillPossible: 'always', why: 'the plan limit is read again as the class is made' },
    GITLAB: { stillPossible: 'always', why: 'the plan limit is read again as the class is made' },
  },
  not_active_class: {
    GITHUB: { stillPossible: 'with_archive', why: 'the class to archive can stop being active' },
    GITLAB: { stillPossible: 'with_archive', why: 'the class to archive can stop being active' },
  },
  empty_slug: {
    GITHUB: { settled: 'made from the name or slug the request sends' },
    GITLAB: { settled: 'made from the name or slug the request sends' },
  },
  slug_taken: {
    GITHUB: { stillPossible: 'always', why: 'other classes can take every candidate' },
    GITLAB: { stillPossible: 'always', why: 'other classes can take every candidate' },
  },
  no_github_token: {
    GITHUB: { stillPossible: 'always', why: 'the caller reads the token again; it can be cleared' },
    GITLAB: NOT_GITLAB,
  },
  user_not_found: {
    GITHUB: { stillPossible: 'always', why: 'the user is read again' },
    GITLAB: NOT_GITLAB,
  },
  git_org_not_found: {
    GITHUB: {
      stillPossible: 'always',
      why: 'the organization row is read again (an id that is not text is refused from the request alone)',
    },
    GITLAB: NOT_GITLAB,
  },
  not_org_admin: {
    GITHUB: { stillPossible: 'always', why: 'Github is asked again' },
    GITLAB: NOT_GITLAB,
  },
  org_admin_check_failed: {
    GITHUB: { stillPossible: 'always', why: 'Github is asked again' },
    GITLAB: NOT_GITLAB,
  },
  github_app_not_connected: {
    GITHUB: {
      stillPossible: 'always',
      why: 'the installation is read again; a dry run never repairs it (will_reconnect)',
    },
    GITLAB: NOT_GITLAB,
  },
  github_org_renamed: {
    GITHUB: { stillPossible: 'always', why: 'the installation repair can find a new name' },
    GITLAB: NOT_GITLAB,
  },
  github_rate_limited: {
    GITHUB: { stillPossible: 'always', why: 'the installation repair asks Github' },
    GITLAB: NOT_GITLAB,
  },
  content_repo_taken: {
    GITHUB: { stillPossible: 'always', why: 'another class can take the name' },
    GITLAB: NOT_GITLAB,
  },
  content_repo_exists: {
    GITHUB: { stillPossible: 'always', why: 'a repository of that name can be made on Github' },
    GITLAB: NOT_GITLAB,
  },
  content_repo_race: {
    GITHUB: { stillPossible: 'always', why: 'taken between the check and the insert' },
    GITLAB: NOT_GITLAB,
  },
  gitlab_group_required: {
    GITHUB: NOT_GITHUB,
    GITLAB: { settled: 'the group the request names' },
  },
  gitlab_not_connected: {
    GITHUB: NOT_GITHUB,
    GITLAB: { stillPossible: 'always', why: 'the connection is read again' },
  },
  gitlab_unreachable: {
    GITHUB: NOT_GITHUB,
    GITLAB: { stillPossible: 'always', why: 'Gitlab is asked again' },
  },
  not_group_admin: {
    GITHUB: NOT_GITHUB,
    GITLAB: { stillPossible: 'always', why: 'Gitlab is asked again' },
  },
  gitlab_subgroup_exists: {
    GITHUB: NOT_GITHUB,
    GITLAB: {
      stillPossible: 'always',
      why: 'a subgroup can be made, another class can take the looked-up slug so the create uses a path never read, and a same-name subgroup was not settled',
    },
  },
  gitlab_subgroup_failed: {
    GITHUB: NOT_GITHUB,
    GITLAB: {
      stillPossible: 'always',
      why: 'a write that can fail, or a group that lets only owners make subgroups',
    },
  },
};

/**
 * Every refusal a create can still give once its dry run passed, from
 * `REFUSALS_AFTER_DRY_RUN`: for this provider, whatever is still possible
 * always, and what is still possible only with an import or a class to
 * archive when the request has one. Settled reasons are left out.
 */
export const refusalsStillPossible = (
  provider: CreatePlan['provider'],
  request: { import: boolean; archive: boolean }
): CreateRefusalReason[] =>
  CREATE_REFUSAL_REASONS.filter(reason => {
    const row = REFUSALS_AFTER_DRY_RUN[reason][provider];
    if ('settled' in row) return false;
    return (
      row.stillPossible === 'always' ||
      (row.stillPossible === 'with_import' && request.import) ||
      (row.stillPossible === 'with_archive' && request.archive)
    );
  });

/** A dry run's answer: the plan, or the refusal the create would give. */
export type CreateDryRunOutcome = { ok: true; dryRun: true; plan: CreatePlan } | CreateRefusal;

/** The tools of the rows the create hands on (the CREATE row's is the actor's). */
export interface CreateTools {
  /** The import's rows (`web:classroom.import`). */
  import: string;
  /** The archive-and-continue swap's rows (`web:classroom.create_archive_and_continue`). */
  archiveAndContinue: string;
}

/** The Github create's refusal when the caller has no Github token. */
export const GITHUB_REQUIRED_MESSAGE = 'Creating a classroom currently requires Github.';

/**
 * The create wizard's slug rule, the same as the web's `slugify`
 * (apps/webapp `_user.create-classroom/utils.ts`). Not the services'
 * `classroomSlug.slugify`, which coerces a non-string with `String()`; both
 * creates refuse a name that is not text before it gets here.
 */
const slugifyName = (str: string) =>
  str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const refuse = (reason: CreateRefusalReason, message: string): CreateRefusal => ({
  ok: false,
  reason,
  message,
});

/** The refusal when every slug candidate is taken; `hint` says what to change. */
const slugTakenMessage = (slug: string, hint: string) =>
  `'${slug}' and every variation of it are already taken — ${hint}`;

/** The reads of a Gitlab group's contents a dry run makes (`GitLabProvider`). */
type SubgroupReads = Pick<GitLabProvider, 'getGroup' | 'repositoryExists' | 'listSubgroups'>;

/**
 * Whether Gitlab will take a class subgroup at `<parent>/<path>` named `name`,
 * by reads only: `taken` when a group or a project is at that path (a full
 * path names one of them); `unverified` when a subgroup of the parent has the
 * same name, exactly or but for case, the listing was cut off, or a read
 * failed; else `path_available` (see `CreatePlan.checks.subgroup`).
 */
async function classSubgroupCheck(
  reads: SubgroupReads,
  parent: string,
  path: string,
  name: string
): Promise<'taken' | 'unverified' | 'path_available'> {
  type Read = 'taken' | 'unknown' | 'free';
  const outcomes: Read[] = await Promise.all([
    reads.getGroup(`${parent}/${path}`).then(
      (): Read => 'taken',
      (error: unknown): Read =>
        (error as { status?: number })?.status === 404 ? 'free' : 'unknown'
    ),
    reads.repositoryExists(parent, path).then(
      (exists): Read => (exists ? 'taken' : 'free'),
      (): Read => 'unknown'
    ),
    reads.listSubgroups(parent).then(
      ({ subgroups, complete }): Read =>
        !complete || subgroups.some(g => g.name.toLowerCase() === name.toLowerCase())
          ? 'unknown'
          : 'free',
      (): Read => 'unknown'
    ),
  ]);
  if (outcomes.includes('taken')) return 'taken';
  return outcomes.includes('unknown') ? 'unverified' : 'path_available';
}

/** The refusal when the class subgroup's path is already a group on Gitlab. */
const subgroupExistsMessage = (slug: string, parent: string) =>
  `A subgroup named '${slug}' already exists in ${parent} on Gitlab. Pick a different classroom name, or rename or remove that subgroup.`;

/**
 * The first free slug candidate now, by the rule the create retries down and
 * the availability check reads (`classroomSlugCandidates`), or null when every
 * candidate is taken. One read.
 */
const firstFreeClassroomSlug = async (slug: string, orgLogin: string) => {
  const candidates = classroomSlugCandidates(slug, orgLogin);
  const taken = new Set(
    (
      await getPrisma().classroom.findMany({
        where: { slug: { in: candidates } },
        select: { slug: true },
      })
    ).map(c => c.slug)
  );
  return candidates.find(c => !taken.has(c)) ?? null;
};

const limitRefusal = (
  message: string,
  activeClassrooms: ActiveClassroomSummary[]
): Extract<CreateOutcome, { ok: false }> => ({
  ok: false,
  reason: 'active_class_limit',
  message,
  activeClassrooms,
});

/** The gate's refusal as a create refusal: the limit (with its classes), or a class not theirs. */
const gateRefusal = (
  gate: Extract<CreateGate, { ok: false }>
): Extract<CreateOutcome, { ok: false }> =>
  'activeClassLimit' in gate.response
    ? limitRefusal(gate.response.error, gate.response.activeClassLimit.activeClassrooms)
    : refuse('not_active_class', gate.response.error);

/** The caller's actor must be the creator, who becomes the classroom's OWNER. */
const assertCreator = (userId: string, actor: AuditActor) => {
  if (actor.userId !== userId || actor.role !== 'OWNER') {
    throw new Error('classroomCreate: the actor must be the creating user, as OWNER');
  }
};

interface CreateCommon {
  /** The signed-in user creating the classroom (its OWNER and plan owner). */
  userId: string;
  name: unknown;
  slug?: unknown;
  /** The creator's browser zone; validated, else the course starts with none. */
  timezone?: unknown;
  importConfig?: unknown;
  /** "Archive X and continue": one of the user's own active classes. */
  archiveClassroomId?: unknown;
  actor: AuditActor;
  tools: CreateTools;
  /**
   * Run every check, in the create's order and with its refusals, and write
   * nothing (on Gitlab, except a refreshed connection token): answer what
   * the create would make (`CreateDryRunOutcome`).
   */
  dryRun?: boolean;
}

/** Whether the request names a class to archive ("Archive X and continue"). */
const namesClassToArchive = (archiveClassroomId: unknown) =>
  typeof archiveClassroomId === 'string' && archiveClassroomId !== '';

/**
 * A dry run's last steps, at the point where the create would commit: the
 * likely slug (refused as the create would when every candidate is taken)
 * and the import's plan.
 */
async function dryRunPlan({
  userId,
  archiveRequested,
  slug,
  slugOrgLogin,
  slugTakenHint,
  state,
  target,
  plan,
  subgroup,
}: {
  /** The creator, the user `prepare` checked the import for. */
  userId: string;
  /**
   * Whether the request names a class to archive. Not the gate's answer: with
   * a free slot the gate archives nothing, yet the create can still refuse
   * that class (`not_active_class`) once the slot is taken.
   */
  archiveRequested: boolean;
  slug: string;
  slugOrgLogin: string;
  slugTakenHint: string;
  state: classroomImportService.ImportRequestState;
  /**
   * The new classroom's provider and organization row (null when the create
   * would record it), for the import's project template notes.
   */
  target: ImportTargetOrganization;
  plan: Omit<
    CreatePlan,
    'slug' | 'import' | 'subgroupPath' | 'checks' | 'refusalsStillPossible'
  > & {
    checks: Omit<CreatePlan['checks'], 'subgroup'>;
  };
  /**
   * Gitlab: the group the class subgroup would be made in, the name the
   * create gives it, and the provider's reads of the group's contents.
   */
  subgroup?: { parent: string; name: string; reads: SubgroupReads };
}): Promise<CreateDryRunOutcome> {
  const likely = await firstFreeClassroomSlug(slug, slugOrgLogin);
  if (!likely) return refuse('slug_taken', slugTakenMessage(slug, slugTakenHint));
  const planned = await classroomImportService.planImport(state, userId, target);
  if ('error' in planned) return refuse('import_refused', planned.error);

  // The create makes the class subgroup at `<group>/<slug>`, named after the
  // classroom, and learns that Gitlab refuses it (a subgroup left from a
  // deleted class, say) only after making the classroom and undoing it;
  // looked up here instead.
  let subgroupCheck: CreatePlan['checks']['subgroup'] = null;
  const subgroupPath = subgroup ? `${subgroup.parent}/${likely}` : null;
  if (subgroup) {
    const found = await classSubgroupCheck(subgroup.reads, subgroup.parent, likely, subgroup.name);
    if (found === 'taken') {
      return refuse('gitlab_subgroup_exists', subgroupExistsMessage(likely, subgroup.parent));
    }
    subgroupCheck = found;
  }
  const checks = { ...plan.checks, subgroup: subgroupCheck };
  return {
    ok: true,
    dryRun: true,
    plan: {
      ...plan,
      checks,
      slug: { requested: slug, likely },
      subgroupPath,
      import: planned.plan,
      refusalsStillPossible: refusalsStillPossible(plan.provider, {
        import: planned.plan !== null,
        archive: archiveRequested,
      }),
    },
  };
}

/** The new classroom's first row: CLASSROOM / CREATE in it, for its creator. */
const recordCreate = (
  actor: AuditActor,
  classroomId: string,
  data: {
    provider: 'GITHUB' | 'GITLAB' | 'NATIVE';
    gitOrganizationId: string;
    status: 'ACTIVE' | 'LOCKED';
    state: classroomImportService.ImportRequestState;
  }
) =>
  recordForActor(actor, {
    classroomId,
    action: 'CREATE',
    resourceType: 'CLASSROOM',
    resourceId: classroomId,
    data: {
      provider: data.provider,
      git_organization_id: data.gitOrganizationId,
      status: data.status,
      // The creator's memberships (`creatorMembershipRows`).
      creator_roles: CREATOR_ROLES_AUDIT,
      ...(data.state.importRequested && data.state.sourceClassroomId
        ? { import_source_classroom_id: data.state.sourceClassroomId }
        : {}),
    },
  });

/**
 * "Archive X and continue", once the new classroom is provisioned, for the
 * creator with the actor's marks (`via`, the client) on the swap's rows;
 * nothing when not asked.
 */
const finishSwap = (
  gate: Extract<CreateGate, { ok: true }>,
  classroomId: string,
  userId: string,
  actor: AuditActor,
  tools: CreateTools
) =>
  gate.archiveClassroomId
    ? finishArchiveAndContinue({
        newClassroomId: classroomId,
        archiveClassroomId: gate.archiveClassroomId,
        userId,
        tool: tools.archiveAndContinue,
        impersonatedBy: actor.impersonatedBy ?? null,
        ...(actor.via ? { via: actor.via } : {}),
        ...(actor.clientId ? { clientId: actor.clientId } : {}),
      })
    : Promise.resolve({ activationWarning: null, audit: NO_SERVICE_AUDIT });

interface CreateGithubArgs extends CreateCommon {
  githubToken: string | null;
  gitOrgId: unknown;
  contentRepo?: unknown;
}

/**
 * Create a classroom in a Github organization the user administers.
 * `githubToken` is the user's own Github token (the org-admin check is asked
 * of Github with it); `gitOrgId` is the organization's row.
 *
 * `dryRun` runs every check and writes nothing; the one write before the
 * create, the app's installation repair, is skipped and reported as
 * `checks.app: 'will_reconnect'`.
 */
export async function createGithub(
  args: CreateGithubArgs & { dryRun?: false }
): Promise<CreateOutcome>;
export async function createGithub(
  args: CreateGithubArgs & { dryRun: true }
): Promise<CreateDryRunOutcome>;
export async function createGithub(
  args: CreateGithubArgs
): Promise<CreateOutcome | CreateDryRunOutcome>;
export async function createGithub({
  userId,
  githubToken,
  gitOrgId,
  name,
  slug: slugInput,
  contentRepo: contentRepoInput,
  timezone: browserTimeZone,
  importConfig,
  archiveClassroomId,
  actor,
  tools,
  dryRun = false,
}: CreateGithubArgs): Promise<CreateOutcome | CreateDryRunOutcome> {
  assertCreator(userId, actor);

  if (!githubToken) {
    return refuse('no_github_token', GITHUB_REQUIRED_MESSAGE);
  }
  const octokit = GitHubProvider.getUserOctokit(githubToken);

  const user = await userService.findById(userId);

  if (!user) {
    return refuse('user_not_found', 'Unauthorized');
  }

  // The creator's browser zone becomes the course's time zone. Validated
  // against Intl and stored canonically; anything else is dropped (the course
  // simply starts with no zone, which the owner can set in General settings)
  // rather than failing the creation over a rendering preference.
  const initialTimeZone = canonicalTimeZone(browserTimeZone);

  // A name is text (not trimmed here, as before); anything else is no name.
  if (!name || typeof name !== 'string') {
    return refuse('name_required', 'Classroom name is required');
  }

  // A Github organization row is named by its text id; anything else is
  // answered as a missing one.
  if (typeof gitOrgId !== 'string' || !gitOrgId) {
    return refuse('git_org_not_found', 'Github organization not found');
  }

  // Get GitOrganization. Reassigned by the installation guard below, which may
  // hand back a repaired row carrying the installation id (and current login).
  let gitOrg = await getPrisma().gitOrganization.findUnique({
    where: { id: gitOrgId },
  });

  // A row that is not a Github organization is answered as a missing one.
  if (!gitOrg || gitOrg.provider !== 'GITHUB') {
    return refuse('git_org_not_found', 'Github organization not found');
  }
  // The row's own id from here on: the one the lookup above matched.
  const orgId = gitOrg.id;

  // Verify user is admin in the selected organization, asked of Github with
  // the user's own token (githubOrgAdmin.ts).
  try {
    const organization = await readOrganizationAdmin(octokit, gitOrg.login);

    if (!organization?.viewerCanAdminister) {
      return refuse('not_org_admin', 'You must be an organization admin to create a classroom');
    }
  } catch (error: unknown) {
    console.error('Error checking org membership:', error instanceof Error ? error.message : error);
    return refuse('org_admin_check_failed', 'Unable to verify organization membership');
  }

  // An org with no installation id cannot be provisioned: `getGitProvider`
  // throws on it, and it throws AFTER the transaction has already created the
  // classroom, its settings and the owner membership — leaving a half-built
  // classroom that also holds the slug the retry wants. Refuse here instead.
  //
  // The id is missing far more often than the app is: rows created GitHub-free
  // by the Classroom ZIP import never had one, and a stale `installation.deleted`
  // could clear one that a reinstall had replaced. So ask GitHub before
  // refusing — most of these are one lookup away from working.
  //
  // The repair may write the row, so a dry run skips it and says the create
  // would reconnect the app first.
  const appCheck = gitOrg.github_installation_id ? 'installed' : 'will_reconnect';
  if (!dryRun && gitOrg.provider === 'GITHUB' && !gitOrg.github_installation_id) {
    // `bypassCooldown` because this is a deliberate create, not a poll.
    // The service's 15 s per-org cooldown exists to stop a button being mashed;
    // honouring it here would have refused the create with "GitHub is rate
    // limiting" when GitHub had never been asked — the instructor would have
    // been told to wait on a limit that only ever lived in this process. One
    // GitHub call per create is fine, and the in-flight map still collapses
    // genuinely simultaneous callers into one request.
    const repair = await gitOrganizationService.repairInstallation(gitOrg.id, {
      bypassCooldown: true,
    });

    if (repair.status === 'connected' || repair.status === 'already-connected') {
      if (!repair.org?.github_installation_id) {
        return refuse(
          'github_app_not_connected',
          `Connect the Classmoji Github app to ${gitOrg.login} before creating a classroom.`
        );
      }

      // The org admin check above ran against the login as it stood BEFORE the
      // repair. A repaired row can come back under a different login (a rename
      // GitHub reports on the installation), and adopting it here would mean
      // provisioning into an organization nobody verified this user administers.
      // Refuse and make the next attempt re-run the check against the new name.
      if (repair.org.login !== gitOrg.login) {
        return refuse(
          'github_org_renamed',
          'The Github organization for this classroom has changed name; reload and try again.'
        );
      }

      gitOrg = repair.org;
    } else if (repair.status === 'rate-limited') {
      // With the local cooldown bypassed, this can now only be GitHub's own
      // 403/429 (a `GitHubRateLimitedError` out of the lookup), so the sentence
      // is allowed to name GitHub — which is what it always claimed.
      return refuse(
        'github_rate_limited',
        `Github is rate limiting installation checks; try again in ${repair.retryAfterSeconds} seconds.`
      );
    } else {
      return refuse(
        'github_app_not_connected',
        `Connect the Classmoji Github app to ${gitOrg.login} before creating a classroom.`
      );
    }
  }
  const org = gitOrg;

  // Slug: prefer client-provided (user override / suggestion) when present, else derive from name.
  // The slug is globally unique, so this is only the FIRST candidate — the
  // create below retries down `slug`, `slug-{org}`, `slug-N` and the row's own
  // slug is what gets returned.
  const slug =
    slugInput && typeof slugInput === 'string' ? slugifyName(slugInput) : slugifyName(name);

  // An empty slug is not a URL. Refuse here rather than store one and let the
  // global unique index reject the next classroom that also slugifies to ''.
  if (!slug) {
    return refuse(
      'empty_slug',
      'That name has no letters or numbers to build a URL from — add some, or set a slug'
    );
  }

  // Internal identifier only — names no repo, and no longer user-editable.
  //
  // Deliberately pinned to the ORIGINAL slug and NOT re-derived if the slug
  // retry suffixes it. Both this and `content_repo` below are unique PER ORG,
  // while the slug suffix answers a GLOBAL collision — so the values picked
  // here stay free whatever the slug ends up as. More importantly, `contentRepo`
  // is validated against GitHub further down ("content repos must be created
  // fresh") and may be a name the user typed; re-deriving it inside the retry
  // would create a classroom pointing at a repo name that gate never saw.
  const contentNamespace = await pickContentNamespace(orgId, org.login, slug);

  // Content repo: the user's name when supplied, else `content-{namespace}`.
  // Sanitized to what GitHub accepts so the stored name and the real repo can
  // never diverge; an input that sanitizes away entirely falls back to the
  // default rather than storing an empty name.
  const contentRepo =
    (typeof contentRepoInput === 'string' ? sanitizeRepoName(contentRepoInput) : '') ||
    defaultContentRepoName(contentNamespace);

  // Two classrooms in one org sharing a content repo would share (and could
  // overwrite or delete) each other's content. The DB unique constraint
  // backstops the race; this check gives a friendly error.
  const repoTaken = await getPrisma().classroom.findFirst({
    where: { git_org_id: orgId, content_repo: contentRepo },
    select: { slug: true },
  });
  if (repoTaken) {
    return refuse(
      'content_repo_taken',
      `Content repo '${contentRepo}' is already used by classroom '${repoTaken.slug}' in this organization — pick a different name`
    );
  }

  // The content repo must be created FRESH. ensureContentRepo adopts a repo
  // that already exists rather than failing, so an existing name here would
  // silently make a student/template repo into this classroom's content repo
  // (and a later classroom delete would offer to delete it). Refuse up front.
  // Availability is best-effort: a failed check (network, rate limit) must not
  // block creation — the DB constraint and ensure behavior are unchanged.
  let contentRepoCheck: 'available' | 'unverified' = 'available';
  try {
    await octokit.rest.repos.get({ owner: org.login, repo: contentRepo });
    return refuse(
      'content_repo_exists',
      `Repository '${contentRepo}' already exists in ${org.login} — content repos must be created fresh; pick another name`
    );
  } catch (error: unknown) {
    if ((error as { status?: number })?.status !== 404) {
      contentRepoCheck = 'unverified';
      console.warn(
        `Could not verify content repo availability for ${org.login}/${contentRepo}:`,
        error instanceof Error ? error.message : error
      );
    }
  }

  // ALL validation that can refuse creation must run BEFORE the transaction —
  // returning an error after it leaves an orphaned classroom that also blocks
  // a same-slug retry. Source-ownership for imports is part of that gate.
  const prepared = await classroomImportService.prepare(user.id, importConfig);
  if ('error' in prepared) return refuse('import_refused', prepared.error);

  // The Free plan's one-active-class rule (classroomCreateGate.ts).
  const gate = await gateClassroomCreate(user.id, archiveClassroomId);
  if (!gate.ok) return gateRefusal(gate);

  // A dry run stops where the create would commit.
  if (dryRun) {
    return dryRunPlan({
      userId: user.id,
      archiveRequested: namesClassToArchive(archiveClassroomId),
      slug,
      slugOrgLogin: org.login,
      slugTakenHint: 'pick a different slug',
      state: prepared.state,
      target: { provider: 'GITHUB', organizationId: orgId },
      plan: {
        provider: 'GITHUB',
        organization: org.login,
        name,
        status: 'ACTIVE',
        contentRepo,
        timeZone: initialTimeZone,
        archiveClassroomId: gate.archiveClassroomId,
        checks: {
          organizationAdmin: true,
          app: appCheck,
          contentRepo: contentRepoCheck,
          organizationRow: 'exists',
        },
      },
    });
  }

  // Create Classroom, Settings, and Membership in transaction.
  //
  // The slug guard wraps the WHOLE `$transaction` call: a P2002 inside an
  // interactive transaction aborts it (Postgres 25P02), so retrying from within
  // would fail every remaining candidate. `classroom.slug` below is therefore
  // the slug that actually won, which is what the response redirects on.
  let classroom;
  try {
    const created = await createWithUniqueClassroomSlug(
      { slug, orgLogin: org.login },
      classroomSlug =>
        getPrisma().$transaction(async tx => {
          // Re-checked under the creator's plan-owner lock, so two creates at
          // once cannot both take the last slot.
          if (gate.status === 'ACTIVE') {
            await classroomLifecycleService.assertCanCreateActive(tx, user.id);
          }
          const row = await tx.classroom.create({
            data: {
              git_org_id: orgId,
              slug: classroomSlug,
              name,
              content_namespace: contentNamespace,
              content_repo: contentRepo,
              created_by: user.id,
              plan_owner_id: user.id,
              status: gate.status,
            },
          });

          await tx.classroomSettings.create({
            data: { classroom_id: row.id, timezone: initialTimeZone },
          });

          await tx.classroomMembership.createMany({
            // Every role, plus their test student ("Student view").
            data: creatorMembershipRows(row.id, user.id),
          });

          return row;
        })
    );
    classroom = created.result;
  } catch (error: unknown) {
    if (error instanceof ClassroomSlugUnavailableError) {
      return refuse('slug_taken', slugTakenMessage(slug, 'pick a different slug'));
    }
    if (classroomLifecycleService.isActiveClassroomLimitError(error)) {
      return limitRefusal(error.message, error.activeClassrooms ?? []);
    }
    // Unique-constraint race on something the guard does NOT retry: the content
    // repo or the internal namespace, claimed between the pre-checks and the
    // insert. A slug collision is no longer one of these, and the collision can
    // be with a classroom in any organization — the slug is globally unique.
    if ((error as { code?: string })?.code === 'P2002') {
      return refuse(
        'content_repo_race',
        'That content repo name was just taken in this organization — adjust and try again'
      );
    }
    throw error;
  }

  // The classroom exists, with its creator as OWNER: its first row. The
  // import below, the teams and an archive swap record their own.
  const audit = await recordCreate(actor, classroom.id, {
    provider: 'GITHUB',
    gitOrganizationId: org.id,
    status: gate.status,
    state: prepared.state,
  });

  // Import from a source classroom if configured (`classroomImport.service.ts`).
  // The classroom teams are made before the background work is handed off.
  const {
    successMessage,
    importJobId,
    importWarnings,
    unreachableSourceOrg,
    audit: importAudit,
  } = await classroomImportService.run({
    state: prepared.state,
    classroom,
    gitOrgLogin: org.login,
    target: { provider: 'GITHUB', organizationId: orgId },
    // The creator is OWNER of the classroom just made.
    actor: { ...actor, tool: tools.import },
    beforeBackground: async () => {
      // Create per-classroom GitHub teams (e.g., "cs101-25w-students", "cs101-25w-assistants")
      const gitProvider = getGitProvider(org);

      try {
        await ensureClassroomTeam(gitProvider, org.login, classroom, 'STUDENT');
      } catch (error: unknown) {
        console.error(
          `Failed to create students team: ${error instanceof Error ? error.message : error}`
        );
      }

      try {
        await ensureClassroomTeam(gitProvider, org.login, classroom, 'ASSISTANT');
      } catch (error: unknown) {
        console.error(
          `Failed to create assistants team: ${error instanceof Error ? error.message : error}`
        );
      }
    },
  });

  // "Archive X and continue": only now that the class exists and its teams
  // were set up is the old class archived and this one made active.
  const swap = await finishSwap(gate, classroom.id, user.id, actor, tools);

  return {
    ok: true,
    classroom: { id: classroom.id, slug: classroom.slug },
    successMessage,
    activationWarning: swap.activationWarning,
    importJobId,
    importWarnings,
    unreachableSourceOrg,
    audit: addServiceAudit(addServiceAudit(audit, importAudit), swap.audit),
  };
}

interface CreateGitlabArgs extends CreateCommon {
  groupId: unknown;
}

/**
 * Create a classroom on GitLab: the group is the organization (connected
 * through the user's GitLab connection, the counterpart of the Github App
 * installation) and the classroom gets its own subgroup, which holds its
 * student projects and whose members are its staff. `groupId` must be one of
 * the groups the user's own connection administers.
 *
 * `dryRun` runs every check and writes nothing except a refreshed Gitlab
 * connection token: the group's row is not recorded, and nothing is made on
 * Gitlab. Its reads of Gitlab get their token through
 * `gitlabConnection.getConnectionToken`, which rotates a token near expiry
 * and saves the new pair on the connection row, as any Gitlab read does (a
 * refresh token is single-use, so the new one must be kept).
 */
export async function createGitlab(
  args: CreateGitlabArgs & { dryRun?: false }
): Promise<CreateOutcome>;
export async function createGitlab(
  args: CreateGitlabArgs & { dryRun: true }
): Promise<CreateDryRunOutcome>;
export async function createGitlab(
  args: CreateGitlabArgs
): Promise<CreateOutcome | CreateDryRunOutcome>;
export async function createGitlab({
  userId,
  groupId: groupIdInput,
  name: nameInput,
  slug: slugInput,
  timezone,
  importConfig,
  archiveClassroomId,
  actor,
  tools,
  dryRun = false,
}: CreateGitlabArgs): Promise<CreateOutcome | CreateDryRunOutcome> {
  assertCreator(userId, actor);

  const name = typeof nameInput === 'string' ? nameInput.trim() : '';
  if (!name) return refuse('name_required', 'Classroom name is required');
  const groupId =
    typeof groupIdInput === 'string' || typeof groupIdInput === 'number'
      ? String(groupIdInput)
      : '';
  if (!groupId) return refuse('gitlab_group_required', 'Pick a Gitlab group');

  const connection = await gitlabConnectionService.findForUser(userId);
  if (!connection) return refuse('gitlab_not_connected', 'Connect Gitlab first.');

  // Import checks that can refuse the create run before anything is made.
  const prepared = await classroomImportService.prepare(userId, importConfig ?? null);
  if ('error' in prepared) return refuse('import_refused', prepared.error);

  // The Free plan's one-active-class rule (classroomCreateGate.ts).
  const gate = await gateClassroomCreate(userId, archiveClassroomId);
  if (!gate.ok) return gateRefusal(gate);

  // The connection's instance: gitlab.com, or the school's own GitLab.
  const instanceId = connection.gitlab_instance_id ?? null;
  const host = await gitlabInstanceService.hostFor(instanceId);
  const provider = new GitLabProvider(
    groupId,
    null,
    () => gitlabConnectionService.getConnectionToken(connection.id),
    host
  );

  // The group must be one the connection's user administers (Maintainer+),
  // exactly the list the picker offered. Never trust the id alone.
  let group;
  try {
    group = (await provider.listGroups()).find(g => String(g.id) === groupId);
  } catch (error: unknown) {
    return refuse(
      'gitlab_unreachable',
      error instanceof Error ? error.message : 'Could not reach Gitlab'
    );
  }
  if (!group) {
    return refuse('not_group_admin', 'You need to be an Owner or Maintainer of that Gitlab group.');
  }

  // The GitLab counterpart of the org row an installation creates. The first
  // connection to reach a group backs it; later ones don't take it over.
  // Group ids repeat across instances: a self-managed one's are scoped.
  const providerId = scopeGitlabId(instanceId, group.id);
  const existing = await getPrisma().gitOrganization.findUnique({
    where: { provider_provider_id: { provider: 'GITLAB', provider_id: providerId } },
  });
  // A dry run records nothing: no row (null below), and the checks go on.
  const gitOrg = dryRun
    ? null
    : existing
      ? await getPrisma().gitOrganization.update({
          where: { id: existing.id },
          data: {
            login: group.full_path,
            base_url: host,
            ...(existing.gitlab_connection_id ? {} : { gitlab_connection_id: connection.id }),
          },
        })
      : await getPrisma().gitOrganization.create({
          data: {
            provider: 'GITLAB',
            provider_id: providerId,
            login: group.full_path,
            base_url: host,
            gitlab_instance_id: instanceId,
            gitlab_connection_id: connection.id,
          },
        });

  const slug = slugifyName(typeof slugInput === 'string' && slugInput ? slugInput : name);
  if (!slug) {
    return refuse(
      'empty_slug',
      'That name has no letters or numbers to build a URL from — add some'
    );
  }
  const groupShortName = group.full_path.split('/').pop() ?? group.full_path;

  // A dry run stops where the create would commit.
  if (dryRun) {
    return dryRunPlan({
      userId,
      archiveRequested: namesClassToArchive(archiveClassroomId),
      slug,
      slugOrgLogin: groupShortName,
      slugTakenHint: 'pick another name',
      state: prepared.state,
      target: { provider: 'GITLAB', organizationId: existing?.id ?? null },
      plan: {
        provider: 'GITLAB',
        organization: group.full_path,
        name,
        status: 'ACTIVE',
        contentRepo: null,
        timeZone: canonicalTimeZone(timezone),
        archiveClassroomId: gate.archiveClassroomId,
        checks: {
          organizationAdmin: true,
          app: null,
          contentRepo: null,
          organizationRow: existing ? 'exists' : 'made_at_create',
        },
      },
      subgroup: { parent: group.full_path, name, reads: provider },
    });
  }
  // Recorded above whenever this is not a dry run.
  if (!gitOrg) throw new Error('classroomCreate: the Gitlab group has no row outside a dry run');
  const contentNamespace = await pickContentNamespace(gitOrg.id, gitOrg.login, slug);

  let classroom;
  try {
    const created = await createWithUniqueClassroomSlug(
      { slug, orgLogin: groupShortName },
      classroomSlug =>
        getPrisma().$transaction(async tx => {
          // Re-checked under the creator's plan-owner lock.
          if (gate.status === 'ACTIVE') {
            await classroomLifecycleService.assertCanCreateActive(tx, userId);
          }
          const row = await tx.classroom.create({
            data: {
              git_org_id: gitOrg.id,
              slug: classroomSlug,
              name,
              content_namespace: contentNamespace,
              content_repo: defaultContentRepoName(contentNamespace),
              created_by: userId,
              plan_owner_id: userId,
              status: gate.status,
            },
          });
          await tx.classroomSettings.create({
            data: { classroom_id: row.id, timezone: canonicalTimeZone(timezone) },
          });
          await tx.classroomMembership.createMany({
            // Every role, plus their test student ("Student view").
            data: creatorMembershipRows(row.id, userId),
          });
          return row;
        })
    );
    classroom = created.result;
  } catch (error: unknown) {
    if (error instanceof ClassroomSlugUnavailableError) {
      return refuse('slug_taken', slugTakenMessage(slug, 'pick another name'));
    }
    if (classroomLifecycleService.isActiveClassroomLimitError(error)) {
      return limitRefusal(error.message, error.activeClassrooms ?? []);
    }
    throw error;
  }

  // The class subgroup, named after the classroom. Its members are the staff
  // (inherited access to every student project); students only ever join
  // their own project. Without it the classroom can't hold repos, so a failure
  // undoes the classroom rather than leaving a half-made one.
  try {
    // Never an existing subgroup: deleting the classroom deletes its subgroup,
    // which must hold only what Classmoji made for it.
    const subgroup = await provider.createSubgroup(group.full_path, name, classroom.slug, {
      adopt: false,
    });
    await getPrisma().classroom.update({
      where: { id: classroom.id },
      // Created fresh above (adopt: false), so deleting the classroom may
      // remove the whole subgroup.
      data: { git_namespace: subgroup.full_path, git_namespace_created: true },
    });
  } catch (error: unknown) {
    // Recorded like any classroom delete, marked as a create that did not
    // finish (the delete and its row together, or neither: then the
    // unfinished classroom is left and the error below is still the answer).
    await classroomService
      .deleteById(classroom.id, { actorId: userId, reason: 'create_rollback' })
      .catch((rollbackError: unknown) => {
        console.error(
          '[create-classroom] Could not remove the unfinished classroom',
          rollbackError
        );
      });
    if ((error as { status?: number }).status === 422) {
      return refuse(
        'gitlab_subgroup_exists',
        subgroupExistsMessage(classroom.slug, group.full_path)
      );
    }
    return refuse(
      'gitlab_subgroup_failed',
      `Could not create the class subgroup on Gitlab: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  // The classroom exists, in its own subgroup, with its creator as OWNER: its
  // first row. (A create undone above was recorded as a delete, not this.)
  const audit = await recordCreate(actor, classroom.id, {
    provider: 'GITLAB',
    gitOrganizationId: gitOrg.id,
    status: gate.status,
    state: prepared.state,
  });

  // `<group>/templates`: where template projects live, shared by every class
  // in the group and kept apart from student work (GitLab's free plan has no
  // "template repo" flag). Idempotent; the first classroom creates it.
  try {
    await provider.createSubgroup(group.full_path, 'Templates', 'templates');
  } catch (error: unknown) {
    console.error('Templates subgroup creation failed:', error);
  }

  // The whole class layout from the start, so the subgroup reads the same on
  // day one as in week ten: `projects` (student and team projects), `teams`
  // (team subgroups) and the Content project. Best-effort: each is also made
  // on first use if this fails.
  const namespace = `${group.full_path}/${classroom.slug}`;
  for (const [path, title] of [
    [GITLAB_PROJECTS_SUBGROUP, 'Projects'],
    [GITLAB_TEAMS_SUBGROUP, 'Teams'],
  ] as const) {
    try {
      await provider.createSubgroup(namespace, title, path);
    } catch (error: unknown) {
      console.error(`${title} subgroup creation failed:`, error);
    }
  }
  try {
    await pageService.ensureContentRepo(classroom.id);
  } catch (error: unknown) {
    console.error('Content project creation failed:', error);
  }

  // Import from a source classroom if asked (settings, repositories, and in
  // the background content, template copies and modules); seeds the default
  // grading scale either way.
  const {
    successMessage,
    importJobId,
    importWarnings,
    unreachableSourceOrg,
    audit: importAudit,
  } = await classroomImportService.run({
    state: prepared.state,
    classroom,
    gitOrgLogin: gitOrg.login,
    target: { provider: 'GITLAB', organizationId: gitOrg.id },
    // The creator is OWNER of the classroom just made.
    actor: { ...actor, tool: tools.import },
  });

  // "Archive X and continue": the subgroup exists now, so the swap can run.
  const swap = await finishSwap(gate, classroom.id, userId, actor, tools);

  return {
    ok: true,
    classroom: { id: classroom.id, slug: classroom.slug },
    successMessage,
    activationWarning: swap.activationWarning,
    importJobId,
    importWarnings,
    unreachableSourceOrg,
    audit: addServiceAudit(addServiceAudit(audit, importAudit), swap.audit),
  };
}

/** What a git-less create takes: no organization, no import (yet). */
type CreateNativeArgs = Omit<CreateCommon, 'importConfig' | 'dryRun'>;

/**
 * Refusals only the git-less create gives, beside `CREATE_REFUSAL_REASONS`.
 * Kept apart because the MCP answers every `CREATE_REFUSAL_REASONS` code and
 * has no git-less create (a parity gap): when it gets one, these move there.
 *
 *  - `email_not_verified`: a Github or Gitlab create needs that account; a
 *    git-less one needs only a Classmoji account, so it must have confirmed
 *    its email first (the root's setup redirect guards pages, not actions).
 */
export const NATIVE_CREATE_REFUSAL_REASONS = ['email_not_verified'] as const;

export const EMAIL_NOT_VERIFIED_MESSAGE = 'Confirm your email address before creating a classroom.';

/** A git-less create's outcome: a create's, or a refusal only it gives. */
export type CreateNativeOutcome =
  | CreateOutcome
  | { ok: false; reason: (typeof NATIVE_CREATE_REFUSAL_REASONS)[number]; message: string };

/**
 * Create a classroom with no git host: modules, quizzes, forms, the calendar
 * and the gradebook, with no repositories (`nativeClassroom.ts` in
 * @classmoji/utils). Anyone signed in may create one; the Free plan's
 * one-active-class rule applies as on Github and Gitlab.
 *
 * The classroom gets a GitOrganization row of its own, of provider NATIVE,
 * made in the same transaction: `git_org_id` stays required, and no git call
 * can succeed on the row (no installation, no connection). Its login is
 * `nativeOrgLogin` (`-native-<classroom id>`, a name no git host allows, so
 * it never collides with a real organization's); its content repo name is a
 * placeholder no git host holds.
 */
export async function createNative({
  userId,
  name,
  slug: slugInput,
  timezone: browserTimeZone,
  archiveClassroomId,
  actor,
  tools,
}: CreateNativeArgs): Promise<CreateNativeOutcome> {
  assertCreator(userId, actor);

  const user = await userService.findById(userId);
  if (!user) return refuse('user_not_found', 'Unauthorized');
  if (!user.email || !user.emailVerified) {
    return { ok: false, reason: 'email_not_verified', message: EMAIL_NOT_VERIFIED_MESSAGE };
  }

  if (!name || typeof name !== 'string' || !name.trim()) {
    return refuse('name_required', 'Classroom name is required');
  }
  const initialTimeZone = canonicalTimeZone(browserTimeZone);

  const slug =
    slugInput && typeof slugInput === 'string' ? slugifyName(slugInput) : slugifyName(name);
  if (!slug) {
    return refuse(
      'empty_slug',
      'That name has no letters or numbers to build a URL from — add some, or set a slug'
    );
  }

  // No import: the state only seeds the default grading scale below.
  const prepared = await classroomImportService.prepare(user.id, null);
  if ('error' in prepared) return refuse('import_refused', prepared.error);

  // The Free plan's one-active-class rule (classroomCreateGate.ts).
  const gate = await gateClassroomCreate(user.id, archiveClassroomId);
  if (!gate.ok) return gateRefusal(gate);

  let created;
  try {
    created = await createWithUniqueClassroomSlug(
      // No organization name to qualify a taken slug with: straight to `-2`.
      { slug, orgLogin: '' },
      classroomSlug =>
        getPrisma().$transaction(async tx => {
          if (gate.status === 'ACTIVE') {
            await classroomLifecycleService.assertCanCreateActive(tx, user.id);
          }
          // Minted here so the organization row can name its classroom.
          const classroomId = crypto.randomUUID();
          const org = await tx.gitOrganization.create({
            data: {
              provider: NATIVE_PROVIDER,
              provider_id: nativeOrgProviderId(classroomId),
              login: nativeOrgLogin(classroomId),
            },
          });
          const row = await tx.classroom.create({
            data: {
              id: classroomId,
              git_org_id: org.id,
              slug: classroomSlug,
              name: name.trim(),
              content_namespace: classroomSlug,
              content_repo: defaultContentRepoName(classroomSlug),
              created_by: user.id,
              plan_owner_id: user.id,
              status: gate.status,
            },
          });
          await tx.classroomSettings.create({
            data: { classroom_id: row.id, timezone: initialTimeZone },
          });
          await tx.classroomMembership.createMany({
            data: creatorMembershipRows(row.id, user.id),
          });
          return { classroom: row, org };
        })
    );
  } catch (error: unknown) {
    if (error instanceof ClassroomSlugUnavailableError) {
      return refuse('slug_taken', slugTakenMessage(slug, 'pick a different slug'));
    }
    if (classroomLifecycleService.isActiveClassroomLimitError(error)) {
      return limitRefusal(error.message, error.activeClassrooms ?? []);
    }
    throw error;
  }
  const { classroom, org } = created.result;

  const audit = await recordCreate(actor, classroom.id, {
    provider: NATIVE_PROVIDER,
    gitOrganizationId: org.id,
    status: gate.status,
    state: prepared.state,
  });

  const {
    successMessage,
    importJobId,
    importWarnings,
    unreachableSourceOrg,
    audit: importAudit,
  } = await classroomImportService.run({
    state: prepared.state,
    classroom,
    gitOrgLogin: org.login,
    actor: { ...actor, tool: tools.import },
  });

  const swap = await finishSwap(gate, classroom.id, user.id, actor, tools);

  return {
    ok: true,
    classroom: { id: classroom.id, slug: classroom.slug },
    successMessage,
    activationWarning: swap.activationWarning,
    importJobId,
    importWarnings,
    unreachableSourceOrg,
    audit: addServiceAudit(addServiceAudit(audit, importAudit), swap.audit),
  };
}

import getPrisma from '@classmoji/database';
import {
  canonicalTimeZone,
  GITLAB_PROJECTS_SUBGROUP,
  GITLAB_TEAMS_SUBGROUP,
} from '@classmoji/utils';
import { INSTRUCTIONS_MAX_CHARS } from '@classmoji/utils/ask-moji/limits';
import { GitHubProvider } from '../git/index.ts';
import { fetchTeamById } from '../git/GitHubProvider.ts';
import * as entitlementService from './entitlement.service.ts';
import {
  NO_SERVICE_AUDIT,
  recordForActor,
  type AuditActor,
  type AuditResourceType,
  type ServiceAudit,
} from './audit.service.ts';
import {
  describeSettingsChange,
  mergeSettingsChanges,
  settingsChangeData,
  settingsValues,
} from './settingsAudit.ts';
// The barrel, whose write half (and the S3 client behind it) loads only when a
// classroom is actually deleted.
import { purgeClassroomMedia } from '../media/index.ts';
import { endLaunchSessions } from './sessionEpoch.ts';
import { parseLearnerNameMode, type LearnerNameMode } from './learnerName.ts';
import { purgeStoredFiles } from '../media/purgeStoredFiles.ts';
import type { Prisma, Role } from '@classmoji/database/client';
import { queueGradeSync } from './ltiGradeQueue.ts';

/**
 * Thrown when a settings write is refused on plan grounds. A distinct class so
 * callers can map it to a 403 rather than letting it surface as a 500 — see
 * `admin.$class.settings.content` and `apps/mcp/src/tools/settings.ts`, both of
 * which catch it. A caller that does not catch it gets a 500, which is the safe
 * direction: the write is refused either way.
 */
export class ClassroomSettingsEntitlementError extends Error {
  readonly reason = 'pro_required';

  constructor(message: string) {
    super(message);
    this.name = 'ClassroomSettingsEntitlementError';
  }
}

/**
 * A settings value refused as malformed, with a machine-readable `code` the web
 * actions and the MCP registry map to a caller error (never a 500).
 */
export type ClassroomSettingsValidationCode =
  | 'TIMEZONE_INVALID'
  | 'INSTRUCTIONS_INVALID'
  | 'INSTRUCTIONS_TOO_LONG'
  | 'START_PAGE_INVALID'
  | 'LEARNER_NAME_DISPLAY_INVALID';

export class ClassroomSettingsValidationError extends Error {
  readonly code: ClassroomSettingsValidationCode;

  constructor(code: ClassroomSettingsValidationCode, message: string) {
    super(message);
    this.name = 'ClassroomSettingsValidationError';
    this.code = code;
  }
}

/**
 * Whitelist of setting fields that are SAFE to expose to the client.
 * NEVER add secret fields (API keys, tokens, etc.) to this list.
 */
const SAFE_SETTINGS_FIELDS = [
  'llm_model',
  'llm_provider',
  'llm_temperature',
  'llm_max_tokens',
  'code_aware_model',
  'exploration_model',
  'question_effort',
  'grading_effort',
  'exploration_effort',
  'syllabus_bot_enabled',
  'syllabus_bot_model',
  'syllabus_bot_effort',
  'content_repo_name',
  'slides_enabled',
  'quizzes_enabled',
  'default_tokens_per_hour',
  'late_penalty_points_per_hour',
  'show_grades_to_students',
  'final_grades_released',
  'show_modules',
  'show_pages',
  'show_repos',
  'default_student_page',
  'recent_viewers_enabled',
  'recently_viewed_enabled',
  'theme',
  'timezone',
  'learner_name_display',
];

/**
 * Find a Classroom by its UUID
 * @param {string} id - UUID of the Classroom
 * @returns {Promise<Object|null>}
 */
export const findById = async (id: string) => {
  return getPrisma().classroom.findUnique({
    where: { id },
    include: {
      git_organization: true,
      settings: true,
      tags: true,
    },
  });
};

/**
 * Find a Classroom by its slug.
 *
 * Classroom.slug is GLOBALLY unique (not just per git organization): it is the
 * sole key in every app URL — /admin/:class, /student/:class, the ICS calendar
 * feed, the autograde callback — and none of those carry an org segment, so a
 * slug shared across orgs would resolve to the wrong classroom.
 * @param {string} slug - URL-friendly slug (e.g., "cs101-fall-2025")
 * @returns {Promise<Object|null>}
 */
export const findBySlug = async (slug: string) => {
  return getPrisma().classroom.findUnique({
    where: { slug },
    include: {
      git_organization: true,
      settings: true,
      tags: true,
    },
  });
};

/**
 * Find all Classrooms for a GitOrganization
 * @param {string} gitOrgId - UUID of the GitOrganization
 * @returns {Promise<Object[]>}
 */
export const findByGitOrgId = async (gitOrgId: string) => {
  return getPrisma().classroom.findMany({
    where: { git_org_id: gitOrgId },
    include: {
      settings: true,
      tags: true,
    },
    orderBy: { created_at: 'desc' },
  });
};

/**
 * Find all Classrooms where a user is a member
 * @param {string} userId - UUID of the User
 * @param {string} [role] - Optional role filter
 * @returns {Promise<Object[]>}
 */
export const findByUserId = async (userId: string, role: Role | null = null) => {
  const where: Prisma.ClassroomMembershipWhereInput = { user_id: userId };
  if (role) where.role = role;

  const memberships = await getPrisma().classroomMembership.findMany({
    where,
    include: {
      classroom: {
        include: {
          git_organization: true,
          settings: true,
        },
      },
    },
    orderBy: { created_at: 'desc' },
  });

  return memberships.map(m => ({
    ...m.classroom,
    membership: {
      role: m.role,
      is_grader: m.is_grader,
      has_accepted_invite: m.has_accepted_invite,
    },
  }));
};

/**
 * Find all active Classrooms
 * @param {Object} query - Optional where clause
 * @returns {Promise<Object[]>}
 */
export const findAll = async (query: Prisma.ClassroomWhereInput = {}) => {
  return getPrisma().classroom.findMany({
    where: { ...query },
    include: {
      git_organization: true,
      settings: true,
    },
    orderBy: { created_at: 'desc' },
  });
};

/**
 * What every classroom creation must say: who created it and whose plan slot it
 * uses (normally the same person). Required here so a new caller cannot leave
 * them out.
 */
export type ClassroomCreateData = Prisma.ClassroomUncheckedCreateInput & {
  created_by: string;
  plan_owner_id: string;
};

/**
 * Create a new Classroom
 * @param {Object} data - Classroom data
 * @param {string} data.git_org_id - UUID of the GitOrganization
 * @param {string} data.slug - URL-friendly slug
 * @param {string} data.name - Display name
 * @param {string} data.content_namespace - Internal identifier (names no repo)
 * @param {string} data.content_repo - GitHub repo holding this classroom's content
 * @param {string} [data.emoji] - Emoji (default: "dart")
 * @returns {Promise<Object>}
 */
export const create = async (data: ClassroomCreateData) => {
  return getPrisma().classroom.create({
    data,
    include: {
      git_organization: true,
      settings: true,
    },
  });
};

/**
 * Create a Classroom with its settings in a transaction
 * @param {Object} classroomData - Classroom data
 * @param {Object} settingsData - ClassroomSettings data (without classroom_id)
 * @returns {Promise<Object>}
 */
export const createWithSettings = async (
  classroomData: ClassroomCreateData,
  settingsData: Prisma.ClassroomSettingsUncheckedCreateWithoutClassroomInput = {}
) => {
  return getPrisma().$transaction(async tx => {
    const classroom = await tx.classroom.create({
      data: classroomData,
    });

    await tx.classroomSettings.create({
      data: {
        classroom_id: classroom.id,
        ...settingsData,
      },
    });

    return tx.classroom.findUnique({
      where: { id: classroom.id },
      include: {
        git_organization: true,
        settings: true,
      },
    });
  });
};

/**
 * Update a Classroom
 * @param {string} id - UUID of the Classroom
 * @param {Object} updates - Fields to update
 * @returns {Promise<Object>}
 */
export const update = async (id: string, updates: Prisma.ClassroomUpdateInput) => {
  return getPrisma().classroom.update({
    where: { id },
    data: updates,
    include: {
      git_organization: true,
      settings: true,
    },
  });
};

/**
 * Options for a transaction that deletes whole classrooms (`deleteById`, each
 * chunk of the sandbox sweep). The delete cascades through every row of the
 * classroom, and a large one takes far longer than Prisma's 5 s default: each
 * deleted submission, for one, scans the grades that reference it, so a class
 * with thousands of submissions needs tens of seconds or more. Up to 10 s to
 * get a pooled connection, and up to 10 minutes for the transaction, so a
 * large classroom can still be deleted. Without a limit this long, every retry
 * would fail the same way, after its media is already gone.
 */
export const CLASSROOM_DELETE_TX = {
  maxWait: 10_000,
  timeout: 10 * 60_000,
};

/** Who is deleting a classroom (`deleteById`), and why when it is not their choice. */
export interface ClassroomDeleteActor {
  actorId: string;
  reason?: 'create_rollback';
}

/**
 * Delete a Classroom by ID.
 *
 * The classroom's media objects in R2 go FIRST (and its hand-in files,
 * `purgeStoredFiles`). Its `media_objects` rows
 * cascade away with the classroom, and after that nothing names the objects —
 * they would sit in the bucket unreachable and unbilled. A purge that fails
 * throws and the classroom is NOT deleted, so the caller can say so and the
 * delete can be retried; the purge is idempotent. A deployment with no media
 * store skips it, and so does a classroom that has never had a media row, so
 * an R2 outage cannot block deleting a classroom with nothing in the bucket.
 *
 * The delete cascades through the classroom's rows, its `audit_logs` among
 * them. What is left of it is one `platform_audit_logs` row, `classroom.delete`:
 * who deleted it (`by.actorId`), its slug, name, git organization and
 * provider, and how many audit rows, memberships and assignments it had
 * (counted just before the delete). `by.reason` marks a delete that is not a
 * person's choice (`create_rollback`: a create that did not finish).
 *
 * All or nothing: the delete and that row are saved in one transaction, like
 * the admin app's content-delivery switches. A row that cannot be written
 * fails the delete, which throws, and the classroom stays (its media, purged
 * first, is not put back; the purge is idempotent, so the delete can simply be
 * retried). An unknown id throws as `classroom.delete` does, and writes no row.
 * The transaction may run as long as a large classroom's delete takes
 * (`CLASSROOM_DELETE_TX`).
 *
 * @param {string} id - UUID of the Classroom
 * @param by - who is deleting it, and why when it is not their choice
 * @returns {Promise<Object>}
 */
export const deleteById = async (id: string, by: ClassroomDeleteActor) => {
  await purgeClassroomMedia(id);
  // Its hand-in files, by the same rule.
  await purgeStoredFiles(id);
  const prisma = getPrisma();
  const [facts, assignments] = await Promise.all([
    prisma.classroom.findUnique({
      where: { id },
      select: {
        slug: true,
        name: true,
        git_organization: { select: { login: true, provider: true } },
        _count: { select: { audit_logs: true, memberships: true } },
      },
    }),
    prisma.assignment.count({ where: { module: { classroom_id: id } } }),
  ]);
  // Nothing to record: the delete answers (throws) as it always has.
  if (!facts) return prisma.classroom.delete({ where: { id } });
  const [, deleted] = await prisma.$transaction(
    [
      // Its launch sessions go first, with their users' epochs bumped, so no
      // cached copy outlives the cascade.
      endLaunchSessions({ classroomId: id }, prisma),
      prisma.classroom.delete({ where: { id } }),
      prisma.platformAuditLog.create({
        data: {
          actor_id: by.actorId,
          action: 'classroom.delete',
          target_type: 'classroom',
          target_id: id,
          classroom_id: id,
          data: {
            slug: facts.slug,
            name: facts.name,
            git_organization: facts.git_organization?.login ?? null,
            provider: facts.git_organization?.provider ?? null,
            counts: {
              audit_rows: facts._count.audit_logs,
              members: facts._count.memberships,
              assignments,
            },
            ...(by.reason ? { reason: by.reason } : {}),
          },
        },
      }),
    ],
    CLASSROOM_DELETE_TX
  );
  return deleted;
};

/** One GitHub artifact the optional delete-cleanup will remove. */
export interface GitHubArtifact {
  kind: 'repo' | 'team';
  org: string;
  /** Repo name or team slug. */
  name: string;
  /** Human label for summaries ('content repo', 'classroom team', …). */
  label: string;
  /**
   * A project team's Github team, by the ids stored for it: the cleanup finds
   * the team by its id in the organization (whatever it is called now) and
   * deletes it under its current slug; `name` is the stored slug, for the
   * summary.
   */
  team?: { orgId: string; teamId: string };
}

/**
 * Pure helper: the duplicate-template repo names an import actually CREATED for
 * this classroom, read out of its `ImportJob.progress`.
 *
 * PROVENANCE, never inference. A template repo is only ever deletable because
 * THIS classroom's import made it — never because it merely looks unused or
 * carries a familiar name. Reference-counting was considered and rejected: in a
 * small org the only classroom referencing a hand-authored original would make
 * that original look exclusive, and cleanup would destroy the instructor's real
 * template. Naming heuristics are equally unsafe — a same-org duplicate is
 * effectively always term-suffixed (the original name is taken), while a
 * CROSS-ORG duplicate usually keeps the bare original name, so the two are
 * indistinguishable by name alone.
 *
 * Reads `id_maps.templates` (canonical: source ref → created name) and the
 * `template_map` alias, tolerating anything in the Json column — a row written
 * by an older shape must degrade to "no template artifacts", never throw.
 * A classroom with no ImportJob (every pre-feature classroom) yields none.
 */
export function importedTemplateRepoNames(progress: unknown): string[] {
  if (!progress || typeof progress !== 'object') return [];
  const record = progress as Record<string, unknown>;
  const idMaps = record.id_maps;
  const sources = [
    idMaps && typeof idMaps === 'object'
      ? (idMaps as Record<string, unknown>).templates
      : undefined,
    record.template_map,
  ];

  const names: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    for (const value of Object.values(source as Record<string, unknown>)) {
      if (typeof value !== 'string') continue;
      const name = value.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(name);
    }
  }
  return names;
}

/**
 * Pure helper: the repo NAMES a set of stored `Repository.template` refs point
 * at WITHIN `orgLogin`, de-duplicated case-insensitively (GitHub repo names and
 * logins are case-insensitive; the first spelling seen wins).
 *
 * Two accepted ref shapes, matching what the app writes: the canonical
 * owner-qualified `owner/name` (the repo-form autocomplete stores GitHub's
 * `full_name`), and a bare `name` (accepted by `repo_create` over MCP), which
 * resolves against the classroom's OWN org exactly as templateImport resolves
 * it. A ref owned by any other account is somebody else's repo and is dropped.
 *
 * Used to work out which OTHER classrooms still point at a duplicate this
 * classroom created — not to discover deletable repos on its own.
 */
export function ownedTemplateRepoNames(
  templateRefs: ReadonlyArray<string | null | undefined>,
  orgLogin: string
): string[] {
  const wantedOwner = orgLogin.toLowerCase();
  const names: string[] = [];
  const seen = new Set<string>();
  for (const ref of templateRefs) {
    const segments = (ref ?? '')
      .split('/')
      .map(segment => segment.trim())
      .filter(Boolean);
    let name: string | null = null;
    if (segments.length === 1) {
      name = segments[0]!;
    } else if (
      segments.length >= 2 &&
      segments.slice(0, -1).join('/').toLowerCase() === wantedOwner
    ) {
      // `owner/name`, or a GitLab group path (`group/templates/name`).
      name = segments[segments.length - 1]!;
    }
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}

/**
 * Pure helper: of the duplicate templates this classroom's import created, the
 * ones no OTHER classroom in the org still points at.
 *
 * The safety guard on top of provenance: an instructor can relink a later
 * term's assignment to a duplicate this classroom made, and deleting it would
 * break that live classroom. Comparison is by resolved repo NAME within the
 * org, so `org/lab1-26w` and a bare `lab1-26w` both count as a reference.
 */
export function exclusiveImportedTemplateNames({
  createdNames,
  otherClassroomTemplateRefs,
  orgLogin,
}: {
  createdNames: string[];
  otherClassroomTemplateRefs: ReadonlyArray<string | null | undefined>;
  orgLogin: string;
}): string[] {
  const stillReferenced = new Set(
    ownedTemplateRepoNames(otherClassroomTemplateRefs, orgLogin).map(name => name.toLowerCase())
  );
  return createdNames.filter(name => !stillReferenced.has(name.toLowerCase()));
}

/**
 * Pure helper: enumerate the GitHub artifacts a classroom owns, from DB-known
 * facts ONLY — the content repo (the classroom's STORED content_repo name),
 * the two conventional classroom teams ({slug}-students / {slug}-assistants),
 * any provider-backed project-team slugs, the classroom's git repos by exact
 * recorded name, and the duplicate TEMPLATE repos its own import created (the
 * caller supplies only those no other classroom in the org still references).
 * Nothing is pattern-matched or discovered live: if the DB doesn't name it, it
 * is not in the plan.
 *
 * Template repos are listed LAST among repos, and any name already claimed by
 * the content repo or an assignment repo is dropped rather than listed twice —
 * one repo must appear once, or the modal double-counts and the executor issues
 * a pointless second DELETE.
 */
export function classroomGitHubArtifactPlan({
  orgLogin,
  slug,
  contentRepo,
  gitRepoNames,
  orgId,
  projectTeams,
  templateRepoNames = [],
}: {
  orgLogin: string;
  slug: string;
  contentRepo: string | null;
  gitRepoNames: string[];
  /** The organization's Github id (GitOrganization.provider_id). */
  orgId: string;
  /** The project teams with a stored Github team id (one with none is not this classroom's to delete). */
  projectTeams: Array<{ slug: string; providerId: string }>;
  /** Import-created duplicate templates nothing else references (see exclusiveImportedTemplateNames). */
  templateRepoNames?: string[];
}): GitHubArtifact[] {
  const plan: GitHubArtifact[] = [];
  const claimed = new Set<string>();
  const pushRepo = (name: string, label: string) => {
    const key = name.toLowerCase();
    if (claimed.has(key)) return;
    claimed.add(key);
    plan.push({ kind: 'repo', org: orgLogin, name, label });
  };

  if (contentRepo) {
    pushRepo(contentRepo, 'content repo');
  }
  for (const name of gitRepoNames) {
    pushRepo(name, 'assignment repo');
  }
  for (const name of templateRepoNames) {
    pushRepo(name, 'template repo');
  }
  for (const suffix of ['students', 'assistants']) {
    plan.push({ kind: 'team', org: orgLogin, name: `${slug}-${suffix}`, label: 'classroom team' });
  }
  for (const team of projectTeams) {
    plan.push({
      kind: 'team',
      org: orgLogin,
      name: team.slug,
      label: 'project team',
      team: { orgId, teamId: team.providerId },
    });
  }
  return plan;
}

/** A classroom's GitHub cleanup plan, loaded from the DB. */
export interface ClassroomGitHubPlan {
  /** Exactly the artifacts that would be deleted, in deletion order. */
  artifacts: GitHubArtifact[];
  /** Content repo held back because a sibling classroom resolves to the same repo. */
  withheld: { name: string; sharedWithSlug: string } | null;
  /** Reason no plan exists at all; reported verbatim as the executor's only failure. */
  unavailable: string | null;
}

/**
 * Load a classroom's GitHub cleanup plan from the DB. Single source of truth
 * for BOTH the danger-zone preview and the executor below, so what the user is
 * shown before confirming is exactly what gets deleted. DB reads only — never
 * calls GitHub, so it is safe in a loader.
 *
 * The content repo is held back (`withheld`, and excluded from `artifacts`)
 * when another classroom in the same org names the SAME content repo — deleting
 * it would take out live content. A DB unique constraint on
 * [git_org_id, content_repo] now prevents new collisions; this guard covers
 * rows that predate it. Teams and assignment repos are per-classroom and never
 * shared.
 *
 * @param {string} classroomId - Classroom whose artifacts to enumerate
 */
export const getClassroomGitHubArtifactPlan = async (
  classroomId: string
): Promise<ClassroomGitHubPlan> => {
  const classroom = await getPrisma().classroom.findUnique({
    where: { id: classroomId },
    include: {
      git_organization: true,
      git_repos: { select: { name: true } },
      // Provenance for the template-repo artifacts: the duplicates THIS
      // classroom's import created. The row survives until the delete cascade,
      // and this plan always runs before it.
      import_job: { select: { progress: true } },
      teams: {
        where: { provider: 'GITHUB', provider_id: { not: null } },
        select: { slug: true, provider_id: true },
      },
    },
  });
  if (!classroom?.git_organization?.login) {
    return { artifacts: [], withheld: null, unavailable: 'no git organization' };
  }
  if (classroom.git_organization.provider === 'GITLAB') {
    return gitlabArtifactPlan(classroom);
  }
  if (classroom.git_organization.provider !== 'GITHUB') {
    return {
      artifacts: [],
      withheld: null,
      unavailable: 'provider not supported for cleanup — artifacts left in place',
    };
  }

  // Template duplicates this classroom's import created, minus any a DIFFERENT
  // classroom in the org has since been relinked to. The `otherRefs` query is
  // skipped entirely when the import created no templates — the common case.
  const orgLogin = classroom.git_organization.login;
  const createdTemplateNames = importedTemplateRepoNames(classroom.import_job?.progress);
  const templateRepoNames = createdTemplateNames.length
    ? exclusiveImportedTemplateNames({
        createdNames: createdTemplateNames,
        otherClassroomTemplateRefs: (
          await getPrisma().repository.findMany({
            where: {
              classroom_id: { not: classroom.id },
              classroom: { git_org_id: classroom.git_org_id },
            },
            select: { template: true },
          })
        ).map(row => row.template),
        orgLogin,
      })
    : [];

  const artifacts = classroomGitHubArtifactPlan({
    orgLogin,
    slug: classroom.slug,
    contentRepo: classroom.content_repo,
    gitRepoNames: classroom.git_repos.map(r => r.name),
    orgId: classroom.git_organization.provider_id,
    // Only teams with a stored Github id are read: a team with none is not
    // linked to a Github team, so nothing on Github is this classroom's.
    projectTeams: classroom.teams.flatMap(t =>
      t.provider_id ? [{ slug: t.slug, providerId: t.provider_id }] : []
    ),
    templateRepoNames,
  });

  if (!classroom.content_repo) {
    return { artifacts, withheld: null, unavailable: null };
  }
  const sharer = await getPrisma().classroom.findFirst({
    where: {
      git_org_id: classroom.git_org_id,
      content_repo: classroom.content_repo,
      id: { not: classroom.id },
    },
    select: { slug: true },
  });
  if (!sharer) {
    return { artifacts, withheld: null, unavailable: null };
  }

  const contentRepo = artifacts.find(a => a.label === 'content repo');
  return {
    artifacts: artifacts.filter(a => a.label !== 'content repo'),
    withheld: contentRepo ? { name: contentRepo.name, sharedWithSlug: sharer.slug } : null,
    unavailable: null,
  };
};

/**
 * A GitLab classroom's cleanup plan. Everything the classroom owns lives in
 * its class subgroup (content project at the root, student and team projects
 * in `projects/`, team subgroups in `teams/`), so deleting that one subgroup
 * removes it all; the plan still lists what is inside so the modal can show
 * it. Import-created template copies live in the top group's `templates`
 * subgroup and are listed (and deleted) one by one, with the same provenance
 * and still-referenced guards as on Github.
 */
async function gitlabArtifactPlan(classroom: {
  id: string;
  git_org_id: string;
  git_namespace: string | null;
  git_namespace_created: boolean;
  content_repo: string | null;
  git_organization: { login: string | null };
  git_repos: Array<{ name: string }>;
  import_job: { progress: unknown } | null;
}): Promise<ClassroomGitHubPlan> {
  const orgLogin = classroom.git_organization.login as string;
  const namespace = classroom.git_namespace;
  // Only ever a subgroup strictly inside the classroom's top group: never the
  // top group itself, whatever the row says.
  if (!namespace || !namespace.toLowerCase().startsWith(`${orgLogin.toLowerCase()}/`)) {
    return {
      artifacts: [],
      withheld: null,
      unavailable: 'no Gitlab class subgroup recorded: nothing deleted on Gitlab',
    };
  }
  const sharer = await getPrisma().classroom.findFirst({
    where: { git_namespace: namespace, id: { not: classroom.id } },
    select: { slug: true },
  });
  if (sharer) {
    return {
      artifacts: [],
      withheld: null,
      unavailable: `class subgroup ${namespace} is shared with classroom '${sharer.slug}': nothing deleted on Gitlab`,
    };
  }

  const templatesGroup = `${orgLogin}/templates`;
  const createdTemplateNames = importedTemplateRepoNames(classroom.import_job?.progress);
  const templateNames = createdTemplateNames.length
    ? exclusiveImportedTemplateNames({
        createdNames: createdTemplateNames,
        otherClassroomTemplateRefs: (
          await getPrisma().repository.findMany({
            where: {
              classroom_id: { not: classroom.id },
              classroom: { git_org_id: classroom.git_org_id },
            },
            select: { template: true },
          })
        ).map(row => row.template),
        orgLogin: templatesGroup,
      })
    : [];
  const teams = await getPrisma().team.findMany({
    where: { classroom_id: classroom.id, provider: 'GITLAB', provider_id: { not: null } },
    select: { slug: true },
  });

  const projects = `${namespace}/${GITLAB_PROJECTS_SUBGROUP}`;
  const artifacts: GitHubArtifact[] = [];
  if (classroom.content_repo) {
    artifacts.push({
      kind: 'repo',
      org: namespace,
      name: classroom.content_repo,
      label: 'content repo',
    });
  }
  for (const repo of classroom.git_repos) {
    artifacts.push({ kind: 'repo', org: projects, name: repo.name, label: 'assignment repo' });
  }
  for (const name of templateNames) {
    artifacts.push({ kind: 'repo', org: templatesGroup, name, label: 'template repo' });
  }
  // The whole subgroup only when Classmoji created it. A classroom that
  // adopted an existing group (older classrooms could) gets its own projects
  // and team subgroups removed one by one, and the group is left alone.
  if (classroom.git_namespace_created) {
    artifacts.push({
      kind: 'team',
      org: orgLogin,
      name: namespace.slice(orgLogin.length + 1),
      label: 'class subgroup',
    });
  }
  for (const team of teams) {
    artifacts.push({
      kind: 'team',
      org: `${namespace}/${GITLAB_TEAMS_SUBGROUP}`,
      name: team.slug,
      label: 'project team',
    });
  }
  return { artifacts, withheld: null, unavailable: null };
}

/**
 * GitLab cleanup: the import-created template copies one by one, then the
 * class subgroup, which takes the content project, every student and team
 * project and every team subgroup with it.
 *
 * Runs with the REQUESTER's own Gitlab connection, never the classroom's (the
 * account that made it), for the same reason the Github path uses the
 * requester's token: Gitlab then checks the person's own rights, so a
 * co-owner can't delete through someone else's account. No connection on
 * this Gitlab, nothing deleted.
 */
async function deleteGitLabArtifacts(
  classroomId: string,
  artifacts: GitHubArtifact[],
  requesterUserId: string | null
): Promise<GitHubCleanupSummary> {
  const summary: GitHubCleanupSummary = {
    deleted_repos: 0,
    deleted_teams: 0,
    skipped: 0,
    failures: [],
  };
  const classroom = await getPrisma().classroom.findUnique({
    where: { id: classroomId },
    include: { git_organization: true },
  });
  if (!classroom?.git_organization) {
    summary.failures.push('no Gitlab group: nothing deleted on Gitlab');
    return summary;
  }
  const org = classroom.git_organization;
  const connection = requesterUserId
    ? await getPrisma().gitLabConnection.findFirst({
        where: { user_id: requesterUserId },
        select: { id: true, gitlab_instance_id: true },
      })
    : null;
  if (!connection || (connection.gitlab_instance_id ?? null) !== (org.gitlab_instance_id ?? null)) {
    summary.failures.push(
      'Connect your own Gitlab account on this Gitlab (Settings) to delete the class on Gitlab: nothing deleted on Gitlab'
    );
    return summary;
  }
  const [{ GitLabProvider }, gitlabConnection, gitlabInstance] = await Promise.all([
    import('../git/GitLabProvider.ts'),
    import('./gitlabConnection.service.ts'),
    import('./gitlabInstance.service.ts'),
  ]);
  const host = org.base_url || (await gitlabInstance.hostFor(org.gitlab_instance_id));
  const provider = new GitLabProvider(
    '',
    null,
    () => gitlabConnection.getConnectionToken(connection.id),
    host
  );

  for (const artifact of artifacts.filter(a => a.label === 'template repo')) {
    try {
      await provider.deleteRepository(artifact.org, artifact.name);
      summary.deleted_repos += 1;
    } catch (error: unknown) {
      if ((error as { status?: number })?.status === 404) {
        summary.skipped += 1;
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      summary.failures.push(`${artifact.label} ${artifact.name}: ${message}`);
    }
  }

  const subgroup = artifacts.find(a => a.label === 'class subgroup');
  if (!subgroup) {
    // Not Classmoji's subgroup: only what Classmoji made in it goes.
    for (const artifact of artifacts.filter(a => a.label !== 'template repo')) {
      try {
        if (artifact.kind === 'repo') {
          await provider.deleteRepository(artifact.org, artifact.name);
          summary.deleted_repos += 1;
        } else if ((await provider.deleteGroup(`${artifact.org}/${artifact.name}`)) === 'missing') {
          summary.skipped += 1;
        } else {
          summary.deleted_teams += 1;
        }
      } catch (error: unknown) {
        if ((error as { status?: number })?.status === 404) {
          summary.skipped += 1;
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        summary.failures.push(`${artifact.label} ${artifact.name}: ${message}`);
      }
    }
    return summary;
  }
  const inside = artifacts.filter(a => a.label !== 'template repo' && a !== subgroup);
  try {
    const outcome = await provider.deleteGroup(`${subgroup.org}/${subgroup.name}`);
    if (outcome === 'missing') {
      summary.skipped += 1 + inside.length;
    } else {
      summary.deleted_teams += 1 + inside.filter(a => a.kind === 'team').length;
      summary.deleted_repos += inside.filter(a => a.kind === 'repo').length;
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    summary.failures.push(`${subgroup.label} ${subgroup.org}/${subgroup.name}: ${message}`);
  }
  return summary;
}

/** Result of the optional GitHub cleanup that precedes a classroom delete. */
export interface GitHubCleanupSummary {
  deleted_repos: number;
  deleted_teams: number;
  /** Artifacts that no longer existed on GitHub (already gone — not an error). */
  skipped: number;
  /** 'label name: reason' entries for artifacts that could not be deleted. */
  failures: string[];
}

/**
 * Best-effort deletion of a classroom's GitHub artifacts (content repo,
 * classroom + project teams, student assignment repos), for the danger-zone
 * "also delete from GitHub" option. MUST run BEFORE the DB delete — the
 * cascade destroys the rows that name these artifacts.
 *
 * Deletions run with the REQUESTING USER's token, never the app installation
 * token — deliberately. Classmoji user tokens are GitHub App user-to-server
 * tokens, so GitHub enforces the intersection of the app's permissions AND the
 * human's own: anything the requesting owner couldn't delete on GitHub
 * themselves fails with a 403 here, regardless of what the app installation
 * could do. There is no app-token fallback.
 *
 * Every deletion is independent and best-effort: a 404 counts as skipped
 * (already gone), any other failure (incl. permission 403s) is recorded and
 * the rest proceed. The classroom rows are never touched here.
 *
 * What gets deleted comes from getClassroomGitHubArtifactPlan — the same plan
 * the danger-zone modal previews. A withheld (shared-namespace) content repo is
 * recorded as a failure: the cleanup did not fully complete.
 *
 * @param {string} classroomId - Classroom whose artifacts to delete
 * @param {string} userToken - The requesting user's GitHub token (required)
 */
export const deleteGitHubArtifacts = async (
  classroomId: string,
  userToken: string,
  { requesterUserId = null }: { requesterUserId?: string | null } = {}
): Promise<GitHubCleanupSummary> => {
  const owner = await getPrisma().classroom.findUnique({
    where: { id: classroomId },
    select: { git_organization: { select: { provider: true } } },
  });
  if (owner?.git_organization?.provider === 'GITLAB') {
    const { artifacts, unavailable } = await getClassroomGitHubArtifactPlan(classroomId);
    if (unavailable) {
      return { deleted_repos: 0, deleted_teams: 0, skipped: 0, failures: [unavailable] };
    }
    return deleteGitLabArtifacts(classroomId, artifacts, requesterUserId);
  }

  if (!userToken) {
    return {
      deleted_repos: 0,
      deleted_teams: 0,
      skipped: 0,
      failures: ['no Github user token — nothing deleted on Github'],
    };
  }

  const { artifacts, withheld, unavailable } = await getClassroomGitHubArtifactPlan(classroomId);
  if (unavailable) {
    return { deleted_repos: 0, deleted_teams: 0, skipped: 0, failures: [unavailable] };
  }

  // User-to-server octokit: GitHub checks the HUMAN's authority per call.
  const octokit = GitHubProvider.getUserOctokit(userToken);
  const summary: GitHubCleanupSummary = {
    deleted_repos: 0,
    deleted_teams: 0,
    skipped: 0,
    failures: [],
  };

  // Recorded before the loop so it leads the failure list.
  if (withheld) {
    summary.failures.push(
      `content repo ${withheld.name}: shared with classroom '${withheld.sharedWithSlug}' — not deleted`
    );
  }

  for (const artifact of artifacts) {
    try {
      if (artifact.kind === 'repo') {
        await octokit.request('DELETE /repos/{owner}/{repo}', {
          owner: artifact.org,
          repo: artifact.name,
        });
        summary.deleted_repos += 1;
      } else {
        // A project team is found by its stored id and deleted under its
        // current slug, so another class's team of the same name is never
        // reached; already gone is skipped. The classroom teams carry no id:
        // their names are reserved for the classroom.
        let teamSlug = artifact.name;
        if (artifact.team) {
          const found = await fetchTeamById(octokit, artifact.team.orgId, artifact.team.teamId);
          if (!found) {
            summary.skipped += 1;
            continue;
          }
          teamSlug = found.slug;
        }
        await octokit.request('DELETE /orgs/{org}/teams/{team_slug}', {
          org: artifact.org,
          team_slug: teamSlug,
        });
        summary.deleted_teams += 1;
      }
    } catch (error: unknown) {
      if ((error as { status?: number })?.status === 404) {
        summary.skipped += 1;
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      summary.failures.push(`${artifact.label} ${artifact.name}: ${message}`);
    }
  }

  return summary;
};

/**
 * Count Classrooms in a GitOrganization
 * @param {string} gitOrgId - UUID of the GitOrganization
 * @returns {Promise<number>}
 */
export const countByGitOrg = async (gitOrgId: string) => {
  return getPrisma().classroom.count({
    where: { git_org_id: gitOrgId },
  });
};

/**
 * Get Classroom with settings SAFE for client consumption.
 * This sanitizes settings to remove API keys and other secrets.
 * NEVER use this for server-side operations that need API keys.
 *
 * @param {Object} classroom - Classroom object (with settings included)
 * @returns {Object} - Classroom with sanitized settings
 */
export const getClassroomForUI = <
  T extends {
    settings?: {
      anthropic_api_key?: string | null;
      openai_api_key?: string | null;
      [key: string]: unknown;
    } | null;
    [key: string]: unknown;
  } | null,
>(
  classroom: T
) => {
  if (!classroom) return null;

  const { settings, ...safeClassroom } = classroom;

  if (!settings) {
    return { ...safeClassroom, settings: null };
  }

  // Only include whitelisted fields in settings
  const safeSettings: Record<string, unknown> = {};
  for (const field of SAFE_SETTINGS_FIELDS) {
    if (settings[field] !== undefined) {
      safeSettings[field] = settings[field];
    }
  }

  // Add computed flags for UI
  safeSettings.has_anthropic_key = Boolean(settings.anthropic_api_key);
  safeSettings.has_openai_key = Boolean(settings.openai_api_key);

  return {
    ...safeClassroom,
    settings: safeSettings,
  };
};

/**
 * Get API key for server-side use only.
 * Call this from actions/loaders for LLM operations.
 * NEVER return this result to the client!
 *
 * @param {string} classroomId - Classroom UUID
 * @returns {Promise<string|null>} - API key or null if not set
 */
export const getClassroomApiKey = async (classroomId: string) => {
  const settings = await getPrisma().classroomSettings.findUnique({
    where: { classroom_id: classroomId },
    select: { anthropic_api_key: true, openai_api_key: true },
  });
  return settings?.anthropic_api_key || settings?.openai_api_key || null;
};

/**
 * Get full Classroom settings for server-side operations.
 * Use this when you need access to API keys for LLM calls.
 * NEVER return this result to the client!
 *
 * @param {string} classroomId - Classroom UUID
 * @returns {Promise<Object|null>} - Full settings object including secrets
 */
export const getClassroomSettingsForServer = async (classroomId: string) => {
  return getPrisma().classroomSettings.findUnique({
    where: { classroom_id: classroomId },
  });
};

/** What `updateClassroomSettings` writes: settings columns and the classroom's display name. */
export interface ClassroomSettingsSave {
  /** Columns of `classroom_settings`, upserted; omit to leave the row alone. */
  settings?: Prisma.ClassroomSettingsUncheckedCreateWithoutClassroomInput;
  /** The classroom row's own columns a settings save may write: its name only. */
  classroom?: { name?: string };
}

/** How the row of one settings save is filed, for a surface that keeps its own. */
export interface ClassroomSettingsAuditOptions {
  /** Default SETTINGS; the gradebook's release keeps GRADES. */
  resourceType?: AuditResourceType;
  /**
   * Saved settings columns the row also carries at its top level, as the
   * surface's rows did before (the release's `final_grades_released`). Each
   * goes through the allow-list like `values`: only a safe column's value,
   * in its shape, is added.
   */
  topLevelFields?: readonly (keyof Prisma.ClassroomSettingsUncheckedCreateWithoutClassroomInput)[];
}

/**
 * Save classroom settings and/or the classroom's name, and record the save.
 *
 * The settings half is an upsert of exactly the columns in `save.settings`
 * (the callers pick them; see the gates below), the name half an update of
 * `name` alone. Settings go first: a refused Pro-only field throws before the
 * name is written.
 *
 * Recorded for `actor` after both writes, as ONE row (`resourceType`, default
 * SETTINGS, on the classroom, action UPDATE) and only when a column actually
 * changed: `fields` (the changed columns), `values` / `previous` (new and old
 * values of the columns `settingsAudit.ts` allows), `<key>_set` /
 * `<key>_cleared` for a key, and `instructions_length` for the Ask Moji
 * instructions, after the saved values of `topLevelFields` (allow-listed the
 * same way). Nothing else goes into the row. `actor: null` records nothing.
 * The previous values are read
 * in the transaction that writes, under a lock on the classroom row, so two
 * overlapping saves are recorded one after the other, each against what the
 * other left. The row is written after the commit.
 *
 * Answers the saved settings row (API keys included: never hand it to a
 * client), the classroom's `id` and `name` when the name was saved (nothing
 * else of the classroom row), and the audit outcome.
 */
export const updateClassroomSettings = async (
  classroomId: string,
  save: ClassroomSettingsSave,
  actor: AuditActor | null,
  { resourceType = 'SETTINGS', topLevelFields = [] }: ClassroomSettingsAuditOptions = {}
) => {
  let updates = save.settings;
  // Turning the syllabus bot ON is Pro-only. Enforced here rather than in the
  // callers because this upsert is the write path shared by the web settings
  // actions and the MCP classroom_settings_update tool. Turning it OFF is
  // always allowed — the feature predates the gate, so Free classrooms with a
  // stale `true` exist and their owners must be able to clear it.
  //
  // NOT the only writer: `classroomConfigImport` and the classroom-creation
  // paths write `classroomSettings` directly. Those are handled at their own
  // sites (config import copies the field as the source stores it, on any plan,
  // decided for #1127; creation paths default it false). A stored `true` on a
  // Free classroom turns nothing on: `askMojiAvailable` still asks for Pro.
  // Any NEW raw writer has to account for this itself.
  //
  // Tested against anything other than `false`/absent rather than `=== true`,
  // so a JSON body carrying the string "true" cannot slip past a strict
  // comparison into Prisma.
  if (updates?.syllabus_bot_enabled !== undefined && updates.syllabus_bot_enabled !== false) {
    const entitlement = await entitlementService.canUseSyllabusBot(classroomId);
    if (!entitlement.allowed) {
      throw new ClassroomSettingsEntitlementError('Ask Moji requires a Pro subscription.');
    }
  }

  // Turning AI quizzes ON is Pro-only too, by the same rule and for the same
  // callers; turning them OFF is always allowed.
  //
  // Unlike the syllabus bot, `quizzes_enabled` defaults to TRUE (schema), and
  // the creation paths leave it true for every classroom, Free included — they
  // write raw, never through here, so this gate never fires on create. What
  // keeps a Free classroom from being served quizzes is the serve-time
  // `assertProTier` on the quiz routes, not this flag. Config import needs no
  // gate of its own: its only caller copies onto a newly created classroom,
  // which is already `true`, so copying `true` changes nothing.
  if (updates?.quizzes_enabled !== undefined && updates.quizzes_enabled !== false) {
    const entitlement = await entitlementService.canUseQuizzes(classroomId);
    if (!entitlement.allowed) {
      throw new ClassroomSettingsEntitlementError('AI Quizzes requires a Pro subscription.');
    }
  }

  // The course time zone: canonical IANA spelling, blank = cleared. Resolved
  // BEFORE the write so a refused zone costs nothing, and here rather than in
  // the callers because the web Settings page, classroom creation/import and the
  // MCP tool all write through this upsert.
  if (updates?.timezone !== undefined) {
    updates = { ...updates, timezone: normalizeTimeZoneSetting(updates.timezone) };
  }

  // The owner's Ask Moji instructions: trimmed, blank = cleared, at most
  // INSTRUCTIONS_MAX_CHARS. Owner-only to read and write (the callers gate
  // it); never in SAFE_SETTINGS_FIELDS, never copied by an import.
  if (updates?.syllabus_bot_instructions !== undefined) {
    updates = {
      ...updates,
      syllabus_bot_instructions: normalizeInstructionsSetting(updates.syllabus_bot_instructions),
    };
  }

  // How learners' names show to other learners: a mode, or null for the
  // default (`learnerName.ts`).
  if (updates?.learner_name_display !== undefined) {
    updates = {
      ...updates,
      learner_name_display: normalizeLearnerNameDisplaySetting(updates.learner_name_display),
    };
  }

  // The student start page: one of the fixed values, or a page of THIS
  // classroom (the one the caller's gate authorized), never another's.
  if (updates?.default_student_page !== undefined) {
    updates = {
      ...updates,
      default_student_page: await resolveStartPageSetting(
        updates.default_student_page,
        classroomId
      ),
    };
  }

  const name = save.classroom?.name;
  const settingsUpdates = updates;
  // The read of the values before the save and the writes are one
  // transaction under a lock on the classroom row, so `previous` is exactly
  // what this save replaced: a save that overlaps another waits for it, then
  // reads what it wrote. FOR NO KEY UPDATE, not FOR UPDATE: it waits for
  // another settings save (and for an update of the classroom row) but not for
  // an insert of a row that references the classroom.
  const { before, settings, classroom } = await getPrisma().$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM classrooms WHERE id = ${classroomId} FOR NO KEY UPDATE`;
    // The values before the save, only when the save is recorded.
    const before = actor
      ? await tx.classroom.findUnique({
          where: { id: classroomId },
          select: { name: true, settings: true },
        })
      : null;

    const settings = settingsUpdates
      ? await tx.classroomSettings.upsert({
          where: { classroom_id: classroomId },
          create: {
            classroom_id: classroomId,
            ...settingsUpdates,
          },
          update: settingsUpdates,
        })
      : null;

    const classroom =
      name !== undefined
        ? await tx.classroom.update({
            where: { id: classroomId },
            data: { name },
            select: { id: true, name: true },
          })
        : null;
    return { before, settings, classroom };
  });
  // The late penalty is in every late grade; the quiz switch decides whether
  // quiz scores are shown (and sent to an LMS) at all.
  if (
    settingsUpdates &&
    ('late_penalty_points_per_hour' in settingsUpdates || 'quizzes_enabled' in settingsUpdates)
  ) {
    await queueGradeSync({ classroomId });
  }

  let audit: ServiceAudit = NO_SERVICE_AUDIT;
  if (actor) {
    const change = mergeSettingsChanges(
      settings && updates
        ? describeSettingsChange(
            'ClassroomSettings',
            before?.settings ?? null,
            settings,
            Object.keys(updates)
          )
        : null,
      classroom ? describeSettingsChange('Classroom', before, classroom, ['name']) : null
    );
    if (change) {
      audit = await recordForActor(actor, {
        classroomId,
        resourceType,
        resourceId: classroomId,
        action: 'UPDATE',
        data: {
          ...(settings ? settingsValues('ClassroomSettings', settings, topLevelFields) : {}),
          ...settingsChangeData(change),
        },
      });
    }
  }
  return { settings, classroom, audit };
};

/**
 * Why a class whose students need no git account can't start needing one, or
 * null: a course link in any state (`lms_linked`), or students whose account
 * an LMS launch made (`launch_only_students`), who have no email or git account
 * to join an organization with (a Student View test student aside, which no
 * roster shows). General settings and the switch both read it.
 */
export const studentGitBlock = async (
  classroomId: string,
  db: Prisma.TransactionClient = getPrisma()
): Promise<'lms_linked' | 'launch_only_students' | null> => {
  const link = await db.ltiCourseLink.findFirst({
    where: { classroom_id: classroomId, classroom: { students_use_git: false } },
    select: { id: true },
  });
  if (link) return 'lms_linked';
  const launchOnly = await db.classroomMembership.findFirst({
    where: {
      classroom_id: classroomId,
      classroom: { students_use_git: false },
      role: 'STUDENT',
      is_test_student: false,
      user: { lti_created_at: { not: null } },
    },
    select: { id: true },
  });
  return launchOnly ? 'launch_only_students' : null;
};

/**
 * Students of the classroom now need a git account (`students_use_git` false
 * to true), so the class can have repositories. One way: nothing turns it off
 * again. Students who joined with no git step go back to pending, and join
 * the organization as in every class; a person who also holds a staff role
 * there keeps their student row. Recorded for `actor` only when it changed.
 *
 * Refused (`refused`, nothing written) for `studentGitBlock`'s reasons.
 */
export const requireGitForStudents = async (classroomId: string, actor: AuditActor | null) => {
  const result = await getPrisma().$transaction(async tx => {
    // FOR UPDATE, so a course being linked (its row references the class)
    // either is seen here or waits for this change.
    await tx.$queryRaw`SELECT id FROM classrooms WHERE id = ${classroomId} FOR UPDATE`;
    const block = await studentGitBlock(classroomId, tx);
    if (block) return block;
    const flipped = await tx.classroom.updateMany({
      where: { id: classroomId, students_use_git: false },
      data: { students_use_git: true },
    });
    if (flipped.count === 0) return null;
    const staff = await tx.classroomMembership.findMany({
      where: { classroom_id: classroomId, role: { not: 'STUDENT' } },
      select: { user_id: true },
    });
    const reset = await tx.classroomMembership.updateMany({
      where: {
        classroom_id: classroomId,
        role: 'STUDENT',
        has_accepted_invite: true,
        user_id: { notIn: staff.map(m => m.user_id) },
      },
      data: { has_accepted_invite: false },
    });
    return { studentsReset: reset.count };
  });
  if (typeof result === 'string') {
    return { changed: false, refused: result, studentsReset: 0, audit: null };
  }
  if (!result) return { changed: false, refused: null, studentsReset: 0, audit: null };
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'SETTINGS',
    resourceId: classroomId,
    action: 'UPDATE',
    data: { students_use_git: true, students_reset: result.studentsReset },
  });
  return { changed: true, refused: null, studentsReset: result.studentsReset, audit };
};

/**
 * Save classroom settings (`updateClassroomSettings` with no name), recorded
 * for `actor` as one row when a column changed. Answers the saved row (API
 * keys included: never hand it to a client) and the audit outcome.
 */
export const updateSettings = async (
  classroomId: string,
  updates: Prisma.ClassroomSettingsUncheckedCreateWithoutClassroomInput,
  actor: AuditActor | null,
  options?: ClassroomSettingsAuditOptions
) => {
  const { settings, audit } = await updateClassroomSettings(
    classroomId,
    { settings: updates },
    actor,
    options
  );
  return { settings: settings!, audit };
};

/** The fixed `default_student_page` values: the dashboard, and a legacy one. */
export const START_PAGE_FIXED_VALUES = ['dashboard', 'repositories'] as const;

/**
 * A `default_student_page` value as stored: one of the fixed values, or
 * `page:<id>` for a page of `classroomId` (read in that classroom). Anything
 * else, another classroom's page included, is a ClassroomSettingsValidationError
 * and nothing is written. The one rule for every writer of the setting: the
 * settings save applies it, so the web route and the MCP tool both do.
 */
export async function resolveStartPageSetting(
  value: unknown,
  classroomId: string
): Promise<string> {
  const refuse = () =>
    new ClassroomSettingsValidationError(
      'START_PAGE_INVALID',
      "The start page must be the dashboard or one of this class's pages."
    );
  if (typeof value !== 'string') throw refuse();
  if ((START_PAGE_FIXED_VALUES as readonly string[]).includes(value)) return value;
  if (!value.startsWith('page:')) throw refuse();
  const pageId = value.slice('page:'.length);
  if (pageId === '') throw refuse();
  const page = await getPrisma().page.findFirst({
    where: { id: pageId, classroom_id: classroomId },
    select: { id: true },
  });
  if (!page) throw refuse();
  return `page:${page.id}`;
}

/**
 * Submitted Ask Moji instructions as they should be stored: null for a clear
 * (null or blank), the trimmed text otherwise, and a
 * ClassroomSettingsValidationError for a non-string or for more than
 * `INSTRUCTIONS_MAX_CHARS` characters.
 */
export function normalizeInstructionsSetting(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new ClassroomSettingsValidationError(
      'INSTRUCTIONS_INVALID',
      'Ask Moji instructions must be text.'
    );
  }
  const text = value.trim();
  if (text === '') return null;
  if (text.length > INSTRUCTIONS_MAX_CHARS) {
    throw new ClassroomSettingsValidationError(
      'INSTRUCTIONS_TOO_LONG',
      `Ask Moji instructions can be at most ${INSTRUCTIONS_MAX_CHARS.toLocaleString('en-US')} characters.`
    );
  }
  return text;
}

/**
 * A submitted time-zone setting as it should be stored: null for a clear (null
 * or blank), the canonical IANA name for a zone Intl knows, and a
 * ClassroomSettingsValidationError for anything else.
 */
export function normalizeTimeZoneSetting(value: unknown): string | null {
  if (value === null || (typeof value === 'string' && value.trim() === '')) return null;
  const canonical = canonicalTimeZone(value);
  if (!canonical) {
    // The rejected value is echoed back to the caller, so it is capped: an
    // arbitrary-length body must not come back verbatim in the error.
    const shown = String(value);
    const echo = shown.length > 64 ? `${shown.slice(0, 64)}…` : shown;
    throw new ClassroomSettingsValidationError(
      'TIMEZONE_INVALID',
      `'${echo}' is not a time zone we recognize. Pick one from the list, or clear it.`
    );
  }
  return canonical;
}

/**
 * A submitted `learner_name_display` as it should be stored: `full`,
 * `first_initial`, or null (or blank) for the default; a
 * ClassroomSettingsValidationError for anything else.
 */
export function normalizeLearnerNameDisplaySetting(value: unknown): LearnerNameMode | null {
  if (value === null || (typeof value === 'string' && value.trim() === '')) return null;
  const mode = parseLearnerNameMode(value);
  if (!mode) {
    throw new ClassroomSettingsValidationError(
      'LEARNER_NAME_DISPLAY_INVALID',
      "Learner names are shown as 'full' (full name) or 'first_initial' (first name and last initial)."
    );
  }
  return mode;
}

/**
 * The classroom's own time zone (classroom_settings.timezone), or null when none
 * is set. THE reader for every server-side date rendering: the public schedule,
 * Ask Moji and the MCP server. Callers resolve the fallback order with
 * @classmoji/utils resolveEffectiveTimeZone (classroom, then caller, then UTC).
 */
export const getTimeZone = async (classroomId: string): Promise<string | null> => {
  const settings = await getPrisma().classroomSettings.findUnique({
    where: { classroom_id: classroomId },
    select: { timezone: true },
  });
  return settings?.timezone ?? null;
};

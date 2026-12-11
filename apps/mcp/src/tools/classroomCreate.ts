/**
 * Creating a classroom from an MCP client, with an optional import from a
 * classroom the caller owns or teaches: the web's create wizard
 * (apps/webapp `_user.create-classroom`), through the same services.
 *
 * - `classroom_create_options` (read): what the caller can create with: their
 *   Github organizations and the app's state on each, their Gitlab groups,
 *   the classrooms they may import from, their plan's active-class allowance,
 *   and the wizard's import defaults.
 * - `classroom_create` (write): a dry run (every check, nothing written, the
 *   plan) or the create itself, under the duplicate guard
 *   (classroomCreateGuard.ts). The services write its rows for the creator
 *   (`creatorActor`: OWNER of the new classroom, `via: 'mcp'`, the client):
 *   CLASSROOM / CREATE, the import's, and an archive swap's.
 *
 * No classroom is involved (`roles: null`): every read is scoped to the
 * session user (their own Github token, their own Gitlab connection, their
 * own memberships), and every id a create uses is resolved on the server from
 * those lists. Reading one's own options writes no audit row. Hidden from Ask
 * Moji and refused under View as (`refuseAgentOrViewAs`).
 */

import getPrisma from '@classmoji/database';
import {
  ClassmojiService,
  GitHubProvider,
  type CreateOutcome,
  type CreatePlan,
  type CreateRefusal,
  type CreateRefusalReason,
  type ImportPlan,
} from '@classmoji/services';
import { readViewerOrganizations } from '@classmoji/services/github-org-admin';
import { canonicalTimeZone, scopeGitlabId } from '@classmoji/utils';
import { uuidString } from '@classmoji/utils/zod-formats';
import { z } from 'zod';
import { WEBAPP_URL } from '../config.ts';
import { creatorActor, noteServiceAudit } from '../mcp/audit.ts';
import { ToolError, type ToolErrorKind } from '../mcp/errors.ts';
import { giveBack, tryConsume, type RateLimitConfig } from '../mcp/rateLimit.ts';
import type { ToolContext, ToolDefinition } from '../mcp/registry.ts';
import {
  classroomMadeSince,
  CreateLockBusyError,
  recentSameNameClassroom,
  withCreateLock,
  type RecentClassroom,
} from './classroomCreateGuard.ts';
import { ok, refuseAgentOrViewAs } from './shared.ts';

/** Where a person installs the Github app or connects Gitlab: the web's create page. */
export const SETUP_URL = `${WEBAPP_URL}/create-classroom`;

export const GITHUB_SIGN_IN_REQUIRED_MESSAGE =
  'Sign in to Classmoji on the web with Github, then retry.';
export const GITHUB_SIGN_IN_AGAIN_MESSAGE =
  'Your Github sign-in has expired. Sign in to Classmoji on the web again, then retry.';

/**
 * The import's settings groups, as the tools name them, to the names the
 * create request uses (`CONFIG_SWITCHES`), and the wizard's default for each:
 * every group on except the API keys and the calendar.
 */
export const IMPORT_SETTINGS = {
  grading: { key: 'grading', default: true },
  grade_scales: { key: 'gradeScales', default: true },
  tokens: { key: 'tokens', default: true },
  features: { key: 'features', default: true },
  ai_config: { key: 'aiConfig', default: true },
  api_keys: { key: 'apiKeys', default: false },
  calendar: { key: 'calendar', default: false },
} as const;

/** The import's content switches (`CONTENT_SWITCHES`); the wizard turns every one on. */
export const IMPORT_CONTENT = {
  pages: { key: 'pages', default: true },
  slides: { key: 'slides', default: true },
  modules: { key: 'modules', default: true },
  forms: { key: 'forms', default: true },
  duplicate_templates: { key: 'duplicateTemplates', default: true },
  lexicon: { key: 'lexicon', default: true },
} as const;

const defaultsOf = (switches: Record<string, { default: boolean }>) =>
  Object.fromEntries(Object.entries(switches).map(([name, entry]) => [name, entry.default]));

/** A classroom as the tools address it: `<org login>/<slug>`. */
export const classroomRef = (classroom: {
  slug: string;
  git_organization?: { login: string | null } | null;
}): string | null =>
  classroom.git_organization?.login
    ? `${classroom.git_organization.login}/${classroom.slug}`
    : null;

/**
 * Whether two `org/slug` references name the same classroom, as the
 * registry's classroom lookup decides it (`authz/classroomContext.ts`): the
 * organization login whatever its case, the slug exactly. Split at the last
 * `/`, so a Gitlab group path compares whole.
 */
export function sameClassroomRef(a: string, b: string): boolean {
  const split = (ref: string) => {
    const at = ref.lastIndexOf('/');
    return at === -1 ? null : { org: ref.slice(0, at).toLowerCase(), slug: ref.slice(at + 1) };
  };
  const left = split(a);
  const right = split(b);
  return !!left && !!right && left.org === right.org && left.slug === right.slug;
}

/** How long a provider's text an agent is handed may be. */
const PROVIDER_TEXT_MAX = 300;

/**
 * Text a provider wrote (a Gitlab error, a group name), as an agent is handed
 * it: control and invisible characters out, cut short
 * (`classroomImport.agentText`, the job view's rule). A self-managed server or
 * a proxy answering a whole page never lands in a result whole.
 */
export const providerText = (value: string, max = PROVIDER_TEXT_MAX): string =>
  ClassmojiService.classroomImport.agentText(value, max);

/** Whether `error` is Github refusing the token itself. */
const isBadCredentials = (error: unknown) =>
  (error as { status?: number } | null)?.status === 401 ||
  Boolean((error as { message?: string } | null)?.message?.includes('Bad credentials'));

/**
 * Clear the caller's stored Github token after Github refused it, only if it
 * is still the token Github refused (a token refreshed meanwhile is kept). A
 * failure here is logged; the caller is told to sign in again either way.
 */
async function clearRefusedToken(userId: string, refusedToken: string): Promise<void> {
  try {
    await ClassmojiService.githubUserToken.clearRevokedTokenForUser(userId, refusedToken);
  } catch (error: unknown) {
    console.error('Failed to clear a Github token Github no longer accepts:', error);
  }
}

export type GithubSession =
  | { state: 'ready'; token: string; octokit: ReturnType<typeof GitHubProvider.getUserOctokit> }
  | { state: 'sign_in_required' }
  | { state: 'sign_in_again' };

/** Whether `error` is Github's rate limit (a 429, or a 403 that says so). */
export const isGithubRateLimit = (error: unknown): boolean => {
  const failure = error as {
    status?: number;
    message?: string;
    response?: { headers?: Record<string, string | undefined> };
  } | null;
  if (failure?.status === 429) return true;
  if (failure?.status !== 403) return false;
  return (
    failure.response?.headers?.['x-ratelimit-remaining'] === '0' ||
    /rate limit/i.test(failure.message ?? '')
  );
};

/** The answer to a Github read that failed for any reason but the token. */
export const githubReadError = (error: unknown, what: string): ToolError =>
  isGithubRateLimit(error)
    ? new ToolError(
        'rate_limited',
        'Github is rate limiting requests for your account. Try again in a few minutes.',
        'GITHUB_RATE_LIMITED'
      )
    : new ToolError('internal', `${what} Try again shortly.`, 'GITHUB_UNREACHABLE', undefined, {
        cause: error,
      });

/**
 * The caller's own Github session: their stored token (refreshed when due),
 * looked up for `userId` only, and asked of Github once. A token Github
 * refuses is cleared. Any other failure to reach Github throws (a rate limit
 * as `rate_limited`).
 */
export async function githubSession(userId: string): Promise<GithubSession> {
  const tokenResult = await ClassmojiService.githubUserToken.getGitHubTokenForUser(userId);
  const token = tokenResult?.token;
  if (!token) return { state: 'sign_in_required' };
  const octokit = GitHubProvider.getUserOctokit(token);
  try {
    await octokit.rest.users.getAuthenticated();
  } catch (error: unknown) {
    if (isBadCredentials(error)) {
      await clearRefusedToken(userId, token);
      return { state: 'sign_in_again' };
    }
    throw githubReadError(error, 'Could not reach Github.');
  }
  return { state: 'ready', token, octokit };
}

/** The Github side of the options: the caller's organizations and the app on each. */
async function githubOptions(userId: string) {
  const session = await githubSession(userId).catch(() => null);
  if (!session) {
    return {
      signed_in: true,
      organizations: [],
      error: 'Could not reach Github.',
      setup_url: SETUP_URL,
    };
  }
  if (session.state !== 'ready') {
    return {
      signed_in: false,
      message:
        session.state === 'sign_in_again'
          ? GITHUB_SIGN_IN_AGAIN_MESSAGE
          : GITHUB_SIGN_IN_REQUIRED_MESSAGE,
      organizations: [],
      setup_url: SETUP_URL,
    };
  }
  const [installations, viewerOrganizations] = await Promise.all([
    ClassmojiService.gitOrganization.listUserInstallations(session.octokit).catch(() => null),
    readViewerOrganizations(session.octokit).catch(() => null),
  ]);
  const adminById = new Map(
    (viewerOrganizations ?? [])
      .filter(org => org.databaseId !== null)
      .map(org => [String(org.databaseId), org.viewerCanAdminister])
  );
  const installed = new Set((installations ?? []).map(i => i.provider_id));
  const organizations = [
    ...(installations ?? []).map(installation => ({
      login: installation.login,
      app: 'installed' as const,
      // Unknown when Github's list of the caller's organizations could not be read.
      admin: viewerOrganizations ? (adminById.get(installation.provider_id) ?? false) : null,
    })),
    ...(viewerOrganizations ?? [])
      .filter(
        org =>
          org.viewerCanAdminister &&
          org.databaseId !== null &&
          !installed.has(String(org.databaseId))
      )
      // Without the installations list, whether the app is on one is unknown.
      .map(org => ({ login: org.login, app: installations ? 'not_installed' : null, admin: true })),
  ];
  return {
    signed_in: true,
    organizations,
    ...(installations ? {} : { error: 'Could not list the Github app installations.' }),
    setup_url: SETUP_URL,
  };
}

interface CreateOptionsArgs {
  source?: string;
}

export const classroomCreateOptionsTool: ToolDefinition<CreateOptionsArgs> = {
  name: 'classroom_create_options',
  title: 'Classroom create options',
  description:
    'What you can create a classroom with, before calling classroom_create: your Github ' +
    'organizations (app installed or not; install it at setup_url), your Gitlab groups, the ' +
    'classrooms you may import from (accepted owner or teacher), with what each holds, your ' +
    "plan's active-class allowance, and the import defaults. Pass source ('org/slug' from " +
    "import_sources) to list that classroom's repositories, so you can ask the user which to " +
    'bring. Your own data only; nothing is changed.',
  scope: 'read',
  roles: null,
  // Reads the caller's organizations and groups from Github and Gitlab.
  annotations: { openWorld: true },
  rateLimit: { capacity: 10, refillPerSecond: 0.1 },
  inputSchema: {
    source: z
      .string()
      .min(1)
      .max(300)
      .optional()
      .describe("An import source as listed in import_sources ('org/slug'): adds its repositories"),
  },
  handler: async (args, ctx) => {
    refuseAgentOrViewAs(ctx);
    const userId = ctx.viewer.userId;
    const options = ClassmojiService.classroomCreateOptions;

    const [github, gitlab, sources, allowance, subscription] = await Promise.all([
      githubOptions(userId),
      options.loadGitLabOptions(userId),
      options.loadImportableClassrooms(userId),
      ClassmojiService.classroomLifecycle.allowanceFor(userId),
      ClassmojiService.subscription.getCurrent(userId),
    ]);

    const referenced = sources.flatMap(source => {
      const ref = classroomRef(source);
      return ref ? [{ ref, source }] : [];
    });
    let picked: (typeof referenced)[number] | undefined;
    if (args.source !== undefined) {
      const wanted = args.source;
      picked = referenced.find(entry => sameClassroomRef(entry.ref, wanted));
      if (!picked) {
        throw new ToolError(
          'not_found',
          `No classroom '${args.source}' among the classrooms you own or teach.`
        );
      }
    }
    const pickedRepositories = picked
      ? await options.importSourceRepositories(userId, picked.source.id)
      : null;

    const activeRefs = await activeClassroomRefs(allowance.active.map(c => c.id));

    return ok({
      github,
      gitlab: {
        enabled: gitlab.enabled,
        connected: gitlab.connection !== null,
        username: gitlab.connection?.username ?? null,
        host: gitlab.host,
        groups: gitlab.groups.map(group => ({
          id: String(group.id),
          full_path: providerText(group.full_path),
          name: providerText(group.name),
        })),
        error: gitlab.error === null ? null : providerText(gitlab.error),
        ...(gitlab.enabled && !gitlab.connection ? { setup_url: SETUP_URL } : {}),
      },
      import_sources: referenced.map(({ ref, source }) => ({
        classroom: ref,
        name: source.name,
        is_owner: source.is_owner,
        quizzes_enabled: source.quizzes_enabled,
        counts: {
          pages: source._count.pages,
          slides: source._count.slides,
          modules: source._count.modules,
          forms: source._count.forms,
          lexicon_terms: source._count.lexicon_terms,
          calendar_events: source._count.calendar_events,
          grade_mappings: source._count.emoji_mappings + source._count.letter_grade_mappings,
          quizzes_in_no_module: source.quizzes_in_no_module,
          repositories: source.repositories.length,
        },
        ...(picked?.ref === ref && pickedRepositories ? { repositories: pickedRepositories } : {}),
      })),
      plan: {
        pro:
          subscription.tier === 'PRO' &&
          ClassmojiService.subscription.isSubscriptionActive(subscription),
        active_class_limit:
          allowance.limit === null
            ? null
            : {
                limit: allowance.limit,
                can_create: allowance.canCreate,
                active: allowance.active.map(c => ({
                  classroom: activeRefs.get(c.id) ?? null,
                  name: c.name,
                })),
              },
      },
      quizzes_copyable: ClassmojiService.entitlement.isQuizRuntimeConfigured(),
      defaults: {
        repositories: 'none: ask the user which to bring',
        settings: defaultsOf(IMPORT_SETTINGS),
        content: defaultsOf(IMPORT_CONTENT),
      },
    });
  },
};

/**
 * The `org/slug` reference of each of the caller's active classes (ids from
 * `allowanceFor`, the caller's own), by id.
 */
export async function activeClassroomRefs(ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await getPrisma().classroom.findMany({
    where: { id: { in: ids } },
    select: { id: true, slug: true, git_organization: { select: { login: true } } },
  });
  return new Map(
    rows.flatMap(row => {
      const ref = classroomRef(row);
      return ref ? [[row.id, ref] as const] : [];
    })
  );
}

// ─── classroom_create ────────────────────────────────────────────────────────

/** The tool name every row of a create is recorded under. */
const CREATE_TOOL = 'classroom_create';

/**
 * A committing create's own budget, beside the registry's bucket (which dry
 * runs and refusals share): 3, then 3 an hour. Taken once the duplicate guard
 * has found nothing to answer with, and given back when the create is refused
 * or fails, so only a create that made a classroom counts.
 */
export const COMMIT_RATE_LIMIT: RateLimitConfig = { capacity: 3, refillPerSecond: 1 / 1200 };
const commitBucketKey = (userId: string) => `${userId}:${CREATE_TOOL}:commit`;

/** How each refusal of the create is answered (`CREATE_REFUSAL_REASONS`, every one). */
interface CreateRefusalAnswer {
  kind: ToolErrorKind;
  /** The answer's code; `reason` in capitals when not given. */
  code?: string;
  /** The refusal is fixed on the web's create page: its link goes with it. */
  setupUrl?: true;
}

export const CREATE_REFUSAL_ANSWERS = {
  name_required: { kind: 'invalid_params' },
  import_refused: { kind: 'forbidden' },
  active_class_limit: { kind: 'forbidden' },
  not_active_class: { kind: 'forbidden' },
  empty_slug: { kind: 'invalid_params' },
  slug_taken: { kind: 'invalid_params' },
  no_github_token: { kind: 'forbidden', code: 'GITHUB_SIGN_IN_REQUIRED' },
  user_not_found: { kind: 'internal' },
  git_org_not_found: { kind: 'not_found' },
  not_org_admin: { kind: 'forbidden' },
  org_admin_check_failed: { kind: 'internal' },
  github_app_not_connected: { kind: 'invalid_params', setupUrl: true },
  github_org_renamed: { kind: 'invalid_params' },
  github_rate_limited: { kind: 'rate_limited' },
  content_repo_taken: { kind: 'invalid_params' },
  content_repo_exists: { kind: 'invalid_params' },
  content_repo_race: { kind: 'invalid_params' },
  gitlab_group_required: { kind: 'invalid_params' },
  gitlab_not_connected: { kind: 'forbidden', setupUrl: true },
  gitlab_unreachable: { kind: 'internal' },
  not_group_admin: { kind: 'forbidden' },
  gitlab_subgroup_exists: { kind: 'invalid_params' },
  gitlab_subgroup_failed: { kind: 'internal' },
} satisfies Record<CreateRefusalReason, CreateRefusalAnswer>;

/** The code a refusal is answered with. */
export const createRefusalCode = (reason: CreateRefusalReason): string =>
  (CREATE_REFUSAL_ANSWERS[reason] as CreateRefusalAnswer).code ?? reason.toUpperCase();

/** How long a refusal's sentence may be: some carry a provider's error text. */
const REFUSAL_TEXT_MAX = 500;

/**
 * The error a refusal of the create (or of its dry run, the same answer) is
 * answered with, its sentence bounded (`providerText`). None is recorded as a
 * refusal: there is no classroom yet, and the web records none either.
 */
async function createRefusalError(refusal: CreateRefusal): Promise<ToolError> {
  const mapped: CreateRefusalAnswer = CREATE_REFUSAL_ANSWERS[refusal.reason];
  const data: Record<string, unknown> = {};
  if (mapped.setupUrl) data.setup_url = SETUP_URL;
  if (refusal.reason === 'active_class_limit') {
    const active = refusal.activeClassrooms ?? [];
    const refs = await activeClassroomRefs(active.map(c => c.id));
    data.active_classrooms = active.map(c => ({ classroom: refs.get(c.id) ?? null, name: c.name }));
  }
  return new ToolError(
    mapped.kind,
    providerText(refusal.message, REFUSAL_TEXT_MAX),
    createRefusalCode(refusal.reason),
    Object.keys(data).length > 0 ? data : undefined
  );
}

type SettingName = keyof typeof IMPORT_SETTINGS;
type ContentName = keyof typeof IMPORT_CONTENT;

interface ClassroomCreateArgs {
  provider: 'github' | 'gitlab';
  dry_run: boolean;
  name: string;
  slug?: string;
  time_zone?: string;
  archive_classroom?: string;
  allow_same_name?: boolean;
  github_organization?: string;
  content_repo?: string;
  gitlab_group_id?: string;
  import?: {
    source: string;
    repositories?: 'all' | Array<{ id: string; include_quizzes?: boolean }>;
    settings?: Partial<Record<SettingName, boolean>>;
    content?: Partial<Record<ContentName, boolean>>;
  };
}

const switchesSchema = <Names extends string>(names: readonly Names[], what: string) =>
  z
    .strictObject(
      Object.fromEntries(names.map(name => [name, z.boolean().optional()])) as Record<
        Names,
        z.ZodOptional<z.ZodBoolean>
      >
    )
    .optional()
    .describe(what);

/** The import's request as the create service reads it (`parseImportRequest`). */
interface ImportConfig {
  sourceClassroomId: string;
  repositories: Array<{ id: string; includeQuizzes: boolean }>;
  config: Record<string, boolean>;
  content: Record<string, boolean>;
}

/**
 * The import part of the request, every id resolved on the server: the source
 * among the classrooms the caller may import from (`loadImportSource`: an
 * accepted OWNER or TEACHER membership), `'all'` and each picked repository
 * among that source's own repositories, and each switch at the wizard's
 * default unless named. Null when it asks for nothing (no repository, every
 * switch off): the service and the web treat that as no import.
 */
async function resolveImport(
  userId: string,
  input: NonNullable<ClassroomCreateArgs['import']>
): Promise<ImportConfig | null> {
  const options = ClassmojiService.classroomCreateOptions;
  const notFound = () =>
    new ToolError(
      'not_found',
      `No classroom '${input.source}' among the classrooms you own or teach.`,
      'IMPORT_SOURCE_NOT_FOUND'
    );
  const match = (await options.loadImportableClassrooms(userId)).find(source => {
    const ref = classroomRef(source);
    return ref !== null && sameClassroomRef(ref, input.source);
  });
  if (!match) throw notFound();
  const source = await options.loadImportSource(userId, match.id);
  if (!source) throw notFound();

  const inSource = new Set(source.repositories.map(r => r.id));
  let repositories: ImportConfig['repositories'];
  if (input.repositories === 'all') {
    // Without their quizzes, as the tool says; the plan's quizzes-left note
    // counts them (`quizzesLeftBehind`).
    repositories = source.repositories.map(r => ({ id: r.id, includeQuizzes: false }));
  } else {
    const picked = input.repositories ?? [];
    const outside = picked.filter(r => !inSource.has(r.id)).map(r => r.id);
    if (outside.length > 0) {
      throw new ToolError(
        'invalid_params',
        `These repositories are not in '${input.source}': ${outside.slice(0, 10).join(', ')}. ` +
          'Use the ids classroom_create_options lists for this source.',
        'REPOSITORY_NOT_IN_SOURCE'
      );
    }
    repositories = picked.map(r => ({ id: r.id, includeQuizzes: r.include_quizzes === true }));
  }

  const switches = (
    names: Record<string, { key: string; default: boolean }>,
    given: Record<string, boolean | undefined> | undefined
  ) =>
    Object.fromEntries(
      Object.entries(names).map(([name, entry]) => [entry.key, given?.[name] ?? entry.default])
    );
  const config = switches(IMPORT_SETTINGS, input.settings);
  const content = switches(IMPORT_CONTENT, input.content);
  const asksForSomething =
    repositories.length > 0 ||
    Object.values(config).some(Boolean) ||
    Object.values(content).some(Boolean);
  return asksForSomething ? { sourceClassroomId: source.id, repositories, config, content } : null;
}

/**
 * The class to archive ("Archive X and continue"), only among the caller's own
 * active classes. With a free slot the create archives nothing whatever is
 * named (the web's rule), so nothing is resolved: undefined.
 */
async function resolveArchive(
  userId: string,
  ref: string
): Promise<{ id: string | undefined; ignored: boolean }> {
  const allowance = await ClassmojiService.classroomLifecycle.allowanceFor(userId);
  if (allowance.canCreate) return { id: undefined, ignored: true };
  const refs = await activeClassroomRefs(allowance.active.map(c => c.id));
  const id = [...refs].find(([, candidate]) => sameClassroomRef(candidate, ref))?.[0];
  if (!id) {
    throw new ToolError(
      'forbidden',
      `'${ref}' is not one of your active classes on the Free plan.`,
      'NOT_ACTIVE_CLASS'
    );
  }
  return { id, ignored: false };
}

/** What the answer says when a named class was left alone: a slot is free. */
const archiveIgnoredNote = (ref: string) =>
  `'${providerText(ref)}' was not archived: your plan has a free slot for this class, so none needs archiving.`;

/** The import job of `classroomId`, as an agent reads it, or null when it has none. */
export async function loadAgentJob(classroomId: string) {
  const job = await getPrisma().importJob.findUnique({
    where: { classroom_id: classroomId },
    select: {
      id: true,
      status: true,
      phase: true,
      progress: true,
      warnings: true,
      error: true,
      updated_at: true,
    },
  });
  return job ? ClassmojiService.classroomImport.toAgentJobView(job) : null;
}

/** A classroom the create made (or made a moment ago), as the answer names it. */
async function classroomAnswer(classroomId: string) {
  const row = await getPrisma().classroom.findUnique({
    where: { id: classroomId },
    select: {
      id: true,
      name: true,
      slug: true,
      status: true,
      git_organization: { select: { login: true, provider: true } },
    },
  });
  if (!row) throw new ToolError('internal', 'The classroom just made could not be read.');
  return {
    classroom: classroomRef(row),
    id: row.id,
    name: row.name,
    slug: row.slug,
    provider: row.git_organization?.provider ?? null,
    status: row.status,
    url: `${WEBAPP_URL}/admin/${row.slug}/dashboard`,
  };
}

/**
 * What to do next while the import runs. A classroom in a nested Gitlab group
 * (an organization login with a `/`) cannot be named to the classroom tools
 * yet, so it is not offered as a reference to poll.
 */
const pollHint = (classroom: string | null, job: { status: string } | null) => {
  if (!job || (job.status !== 'PENDING' && job.status !== 'RUNNING') || !classroom) {
    return undefined;
  }
  return classroom.split('/').length === 2
    ? `Poll import_job_get with classroom '${classroom}' until its status is COMPLETED or FAILED.`
    : 'The import is running. Follow it on the classroom page in the web app: the classroom ' +
        'tools cannot name a classroom in a nested Gitlab group yet.';
};

/** The answer to a committing create the guard found already made. */
async function replayAnswer(classroom: RecentClassroom) {
  const answer = await classroomAnswer(classroom.id);
  const job = await loadAgentJob(classroom.id);
  const next = pollHint(answer.classroom, job);
  return ok({
    created: false,
    already_created: true,
    classroom: answer,
    import: { job },
    message:
      `You created '${classroom.name}' here a few minutes ago, so nothing new was made. ` +
      'To make another classroom with the same name, call again with allow_same_name: true.',
    ...(next ? { next } : {}),
  });
}

/** Tool names of the import's settings and content switches, from the request's. */
const toolSwitchNames = (
  names: Record<string, { key: string }>,
  switches: Record<string, boolean>
) =>
  Object.fromEntries(
    Object.entries(names)
      .filter(([, entry]) => Object.hasOwn(switches, entry.key))
      .map(([name, entry]) => [name, switches[entry.key]])
  );

/** An import plan (`classroomImport.planImport`), under the tools' names. */
const importPlanAnswer = (planned: ImportPlan) => ({
  source: {
    classroom: planned.source.organization
      ? providerText(`${planned.source.organization}/${planned.source.slug}`)
      : null,
    name: planned.source.name,
  },
  repositories: planned.repositories.map(r => ({
    id: r.id,
    title: r.title,
    include_quizzes: r.quizzes,
  })),
  repositories_outside_source: planned.repositoriesOutsideSource,
  settings: toolSwitchNames(IMPORT_SETTINGS, planned.settings),
  content: toolSwitchNames(IMPORT_CONTENT, planned.content),
  counts: {
    repositories: planned.counts.repositories,
    // The picked repositories' assignments, not quiz or form ones: the count
    // the job calls `assignments`. Its key stays as clients already read it.
    repository_assignments: planned.counts.repositoryAssignments,
    quizzes: planned.counts.quizzes,
    forms: planned.counts.forms,
    pages: planned.counts.pages,
    slides: planned.counts.slides,
    lexicon_terms: planned.counts.lexiconTerms,
    media_files: planned.counts.mediaFiles,
    modules: planned.counts.modules,
    calendar_events: planned.counts.calendarEvents,
    grade_mappings: planned.counts.gradeMappings,
  },
  // As the job view hands them over (a forecast template warning names a
  // repository from the source's rows): at most so many, each cut.
  warnings: ClassmojiService.classroomImport.agentWarnings(planned.warnings),
  runs_in_background: planned.runsInBackground,
  background_available: planned.backgroundAvailable,
});

const DRY_RUN_NEXT = 'Show this to the user; call again with dry_run: false to create it.';

/** A dry run's answer: the plan the service returned, under the tools' names. */
function dryRunAnswer(plan: CreatePlan, args: ClassroomCreateArgs, notes: string[]) {
  // A request naming a class to archive can still be refused for it: a slot
  // free now can be taken before the create (the service lists it only when it
  // was handed the class, which a free slot does not need).
  const possible = new Set(plan.refusalsStillPossible);
  if (args.archive_classroom) possible.add('not_active_class');
  return ok({
    dry_run: true,
    would_create: {
      provider: plan.provider,
      organization: providerText(plan.organization),
      name: plan.name,
      slug: {
        requested: plan.slug.requested,
        likely: plan.slug.likely,
        note: 'Settled when the classroom is made: another create can take it first.',
      },
      status: plan.status,
      content_repo: plan.contentRepo,
      subgroup_path: plan.subgroupPath === null ? null : providerText(plan.subgroupPath),
      time_zone: plan.timeZone,
      archive_classroom:
        plan.archiveClassroomId && args.archive_classroom
          ? providerText(args.archive_classroom)
          : null,
    },
    checks: {
      organization_admin: plan.checks.organizationAdmin,
      app: plan.checks.app,
      content_repo: plan.checks.contentRepo,
      subgroup: plan.checks.subgroup,
      organization_row: plan.checks.organizationRow,
    },
    import: plan.import ? importPlanAnswer(plan.import) : null,
    refusals_still_possible: ClassmojiService.classroomCreate.CREATE_REFUSAL_REASONS.filter(
      reason => possible.has(reason)
    ).map(createRefusalCode),
    ...(notes.length > 0 ? { notes } : {}),
    next: DRY_RUN_NEXT,
  });
}

/**
 * A Github dry run for an organization Classmoji has not recorded yet: the
 * create would record it first (a write a dry run never makes), so its other
 * checks wait for the create. The import's plan reads the organization only
 * for its project template notes (an unrecorded one is not the source's) and
 * its login, where the template copies would go (`installation.login`, the
 * login the create records), so it is planned here by the same services the
 * create runs
 * (`classroomImport.prepare`, then `planImport`).
 */
async function unrecordedOrganizationAnswer(
  userId: string,
  login: string,
  importConfig: ImportConfig | null,
  notes: string[]
) {
  let planned: ImportPlan | null = null;
  if (importConfig) {
    const prepared = await ClassmojiService.classroomImport.prepare(userId, importConfig);
    if ('error' in prepared) {
      throw await createRefusalError({
        ok: false,
        reason: 'import_refused',
        message: prepared.error,
      });
    }
    // The organization is not recorded, so it is not the source's: a copied
    // project template gets its note.
    const plan = await ClassmojiService.classroomImport.planImport(prepared.state, userId, {
      provider: 'GITHUB',
      organizationId: null,
      login,
    });
    if ('error' in plan) {
      throw await createRefusalError({ ok: false, reason: 'import_refused', message: plan.error });
    }
    planned = plan.plan;
  }
  return ok({
    dry_run: true,
    would_create: null,
    checks: { organization_row: 'made_at_create' },
    import: planned ? importPlanAnswer(planned) : null,
    message:
      `Classmoji has not recorded ${login} yet. It is recorded when the classroom is made, and ` +
      'the checks of the organization run then; the import above is planned already.',
    ...(notes.length > 0 ? { notes } : {}),
    next: DRY_RUN_NEXT,
  });
}

/** The answer to a committed create. */
async function createdAnswer(
  ctx: ToolContext,
  outcome: Extract<CreateOutcome, { ok: true }>,
  importSource: string | null,
  notes: string[]
) {
  // The CLASSROOM / CREATE row, the import's rows and an archive swap's,
  // written by the services for the creator.
  noteServiceAudit(ctx, outcome.audit);
  const classroom = await classroomAnswer(outcome.classroom.id);
  const job = outcome.importJobId ? await loadAgentJob(outcome.classroom.id) : null;
  const next = pollHint(classroom.classroom, job);
  return ok({
    created: true,
    classroom,
    message: outcome.successMessage,
    activation_warning: outcome.activationWarning,
    import: importSource
      ? {
          source: importSource,
          job,
          // Bounded as the dry run's are (`agentWarnings`).
          warnings: ClassmojiService.classroomImport.agentWarnings(outcome.importWarnings),
          unreachable_source:
            outcome.unreachableSourceOrg === null
              ? null
              : providerText(outcome.unreachableSourceOrg),
        }
      : null,
    ...(notes.length > 0 ? { notes } : {}),
    ...(next ? { next } : {}),
  });
}

/** The caller's Github organization row for an installation they can see, or null. */
const githubOrgRow = (providerId: string) =>
  getPrisma().gitOrganization.findUnique({
    where: { provider_provider_id: { provider: 'GITHUB', provider_id: providerId } },
    select: { id: true },
  });

/**
 * The Gitlab group's row, when Classmoji has one: the group id scoped by the
 * caller's own connection's instance, as the create records it. A read.
 */
async function gitlabOrgRowId(userId: string, groupId: string): Promise<string | null> {
  const connection = await ClassmojiService.gitlabConnection.findForUser(userId);
  if (!connection) return null;
  const row = await getPrisma().gitOrganization.findUnique({
    where: {
      provider_provider_id: {
        provider: 'GITLAB',
        provider_id: scopeGitlabId(connection.gitlab_instance_id ?? null, groupId),
      },
    },
    select: { id: true },
  });
  return row?.id ?? null;
}

/** What a create needs besides the request: the ids resolved for the caller. */
interface Resolved {
  importConfig: ImportConfig | null;
  archiveClassroomId: string | undefined;
  /** What the answer says about the request (a named class left alone). */
  notes: string[];
}

/** The import and the class to archive, each resolved for the caller (see above). */
const resolveRequest = async (userId: string, args: ClassroomCreateArgs): Promise<Resolved> => {
  const importConfig = args.import ? await resolveImport(userId, args.import) : null;
  const archive = args.archive_classroom
    ? await resolveArchive(userId, args.archive_classroom)
    : { id: undefined, ignored: false };
  return {
    importConfig,
    archiveClassroomId: archive.id,
    notes:
      archive.ignored && args.archive_classroom ? [archiveIgnoredNote(args.archive_classroom)] : [],
  };
};

/**
 * A committing create, under the caller's create lock: answered with the
 * classroom a retry already made when the guard finds one (before anything
 * of the request is resolved: a class archived by that create is no longer an
 * active one), else resolved, counted against the commit budget and made. A
 * create refused or failing gives its budget back.
 */
async function guardedCreate(
  ctx: ToolContext,
  args: ClassroomCreateArgs,
  gitOrgId: () => Promise<string | null>,
  create: (resolved: Resolved) => Promise<CreateOutcome>
) {
  const userId = ctx.viewer.userId;
  try {
    return await withCreateLock(userId, async () => {
      if (!args.allow_same_name) {
        const orgId = await gitOrgId();
        const existing = orgId
          ? await recentSameNameClassroom({ userId, gitOrgId: orgId, name: args.name })
          : null;
        if (existing) return replayAnswer(existing);
      }
      const key = commitBucketKey(userId);
      if (!tryConsume(key, COMMIT_RATE_LIMIT)) {
        throw new ToolError(
          'rate_limited',
          'Too many classrooms created in a short time: at most 3, then 3 an hour. Retry later.',
          'CREATE_RATE_LIMITED'
        );
      }
      let outcome: CreateOutcome;
      let resolved: Resolved;
      // The same clock the classroom's `created_at` comes from: the Prisma
      // client fills that default in this process (`@default(now())`, set on
      // the client, not by the database), and the create service runs here.
      const startedAt = new Date();
      /**
       * Whether this call made its classroom. A lookup that fails counts as
       * made, so the budget stays spent; only a lookup that finds none gives
       * it back.
       */
      const madeByThisCall = async (): Promise<boolean> => {
        try {
          const orgId = await gitOrgId();
          if (orgId === null) return false;
          return await classroomMadeSince({
            userId,
            gitOrgId: orgId,
            name: args.name,
            since: startedAt,
          });
        } catch {
          return true;
        }
      };
      try {
        resolved = await resolveRequest(userId, args);
        outcome = await create(resolved);
      } catch (error: unknown) {
        // The creates can throw after the classroom is saved.
        if (!(await madeByThisCall())) giveBack(key, COMMIT_RATE_LIMIT);
        throw error;
      }
      if (!outcome.ok) {
        // A Gitlab subgroup refusal comes after the classroom was saved, and
        // its row stays when the undo could not remove it.
        const mayLeaveClassroom =
          outcome.reason === 'gitlab_subgroup_failed' ||
          outcome.reason === 'gitlab_subgroup_exists';
        if (!mayLeaveClassroom || !(await madeByThisCall())) giveBack(key, COMMIT_RATE_LIMIT);
        throw await createRefusalError(outcome);
      }
      return createdAnswer(
        ctx,
        outcome,
        resolved.importConfig ? (args.import?.source ?? null) : null,
        resolved.notes
      );
    });
  } catch (error: unknown) {
    if (error instanceof CreateLockBusyError) {
      throw new ToolError(
        'rate_limited',
        'A classroom create of yours is still running. Retry in a minute: if it made this ' +
          'classroom, the same call then answers with it.',
        'CREATE_IN_PROGRESS'
      );
    }
    throw error;
  }
}

export const classroomCreateTool: ToolDefinition<ClassroomCreateArgs> = {
  name: 'classroom_create',
  title: 'Create a classroom',
  description:
    'Creates a classroom on Github or Gitlab, optionally importing from a classroom you own ' +
    "or teach, as the web's create wizard does. Call classroom_create_options first. Call " +
    'with dry_run: true first: it runs every check, makes nothing and returns the plan ' +
    '(likely slug, what the import copies, refusals still possible). Show it to the user, ' +
    'then call again with dry_run: false. Ask the user for their time zone (time_zone, e.g. ' +
    'America/New_York). Github: github_organization is a login from the options, with the ' +
    'Classmoji app installed; for one Classmoji has not recorded yet, a dry run plans only ' +
    'the import. Gitlab: gitlab_group_id from the options. import.source is ' +
    "'org/slug' from import_sources. import.repositories defaults to none: ask the user " +
    "which to bring (ids from classroom_create_options with source) or pass 'all', which " +
    'brings none of their quizzes: list each with include_quizzes: true for those. Settings ' +
    'default on except api_keys and calendar; content defaults on. A committed call returns ' +
    'the classroom and, with an import, its job: poll import_job_get until it ends. The same ' +
    'name again within 15 minutes returns the classroom already made (already_created); ' +
    'allow_same_name: true makes another. On the Free plan with a class already active, ' +
    'archive_classroom names the one to archive.',
  scope: 'write',
  roles: null,
  // Makes a classroom, a Github or Gitlab content repository, teams or
  // subgroups, and copies another classroom's material: confirmed by a person.
  annotations: { destructive: true, idempotent: false, openWorld: true },
  // Dry runs and refusals share this; a committing create that makes a
  // classroom also takes its own budget (COMMIT_RATE_LIMIT).
  rateLimit: { capacity: 10, refillPerSecond: 1 / 60 },
  inputSchema: {
    provider: z.enum(['github', 'gitlab']).describe('Where the classroom lives'),
    dry_run: z
      .boolean()
      .describe('true: run every check and return the plan, making nothing; false: create it'),
    name: z.string().trim().min(1).max(200).describe('The classroom name'),
    slug: z.string().max(100).optional().describe('The URL slug; made from the name when left out'),
    time_zone: z
      .string()
      .max(64)
      .optional()
      .describe(
        "The course's IANA time zone (e.g. America/New_York): ask the user; none when left out"
      ),
    archive_classroom: z
      .string()
      .min(1)
      .max(300)
      .optional()
      .describe("Free plan: one of your active classes ('org/slug') to archive for this one"),
    allow_same_name: z
      .boolean()
      .optional()
      .describe('Create even when you made a classroom of this name here in the last 15 minutes'),
    github_organization: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe('Github: the organization login (from classroom_create_options)'),
    content_repo: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe(
        'Github: the content repository name. Left out, Classmoji names it content-<name> from ' +
          "the slug, without the organization's prefix, unique in the organization"
      ),
    gitlab_group_id: z
      .string()
      .regex(/^\d{1,20}$/, 'Must be a Gitlab group id (digits)')
      .optional()
      .describe('Gitlab: the group id (from classroom_create_options)'),
    import: z
      .strictObject({
        source: z
          .string()
          .min(1)
          .max(300)
          .describe("A classroom you own or teach ('org/slug' from import_sources)"),
        repositories: z
          .union([
            z.literal('all'),
            z
              .array(
                z.strictObject({
                  id: uuidString().describe('A repository id of the source'),
                  include_quizzes: z
                    .boolean()
                    .optional()
                    .describe("Also copy the repository's quizzes (default false)"),
                })
              )
              .max(500),
          ])
          .optional()
          .describe(
            "Repositories to copy with their assignments: a list, or 'all' (without their " +
              'quizzes); none by default'
          ),
        settings: switchesSchema(
          Object.keys(IMPORT_SETTINGS) as SettingName[],
          'Settings groups to copy (default: all but api_keys and calendar)'
        ),
        content: switchesSchema(
          Object.keys(IMPORT_CONTENT) as ContentName[],
          'Content to copy (default: all)'
        ),
      })
      .optional()
      .describe('Copy from a classroom you own or teach'),
  },
  handler: async (args, ctx) => {
    refuseAgentOrViewAs(ctx);
    const userId = ctx.viewer.userId;

    if (args.provider === 'github') {
      if (!args.github_organization) {
        throw new ToolError(
          'invalid_params',
          'github_organization is required for a Github classroom.',
          'GITHUB_ORGANIZATION_REQUIRED'
        );
      }
      if (args.gitlab_group_id !== undefined) {
        throw new ToolError('invalid_params', 'gitlab_group_id is for a Gitlab classroom.');
      }
    } else {
      if (!args.gitlab_group_id) {
        throw new ToolError(
          'invalid_params',
          'gitlab_group_id is required for a Gitlab classroom.',
          'GITLAB_GROUP_REQUIRED'
        );
      }
      if (args.github_organization !== undefined || args.content_repo !== undefined) {
        throw new ToolError(
          'invalid_params',
          'github_organization and content_repo are for a Github classroom.'
        );
      }
    }

    // The service would quietly drop a zone it cannot read; refused here.
    let timeZone: string | undefined;
    if (args.time_zone !== undefined) {
      timeZone = canonicalTimeZone(args.time_zone) ?? undefined;
      if (!timeZone) {
        throw new ToolError(
          'invalid_params',
          `'${args.time_zone}' is not a time zone. Use an IANA name such as America/New_York.`,
          'INVALID_TIME_ZONE'
        );
      }
    }

    // Every id the create gets is resolved for this user (`resolveRequest`).
    const common = (resolved: Resolved) => ({
      userId,
      name: args.name,
      slug: args.slug,
      timezone: timeZone,
      importConfig: resolved.importConfig,
      archiveClassroomId: resolved.archiveClassroomId,
      actor: creatorActor(ctx, CREATE_TOOL),
      tools: { import: CREATE_TOOL, archiveAndContinue: CREATE_TOOL },
    });

    if (args.provider === 'gitlab') {
      const groupId = args.gitlab_group_id as string;
      if (args.dry_run) {
        const resolved = await resolveRequest(userId, args);
        const outcome = await ClassmojiService.classroomCreate.createGitlab({
          ...common(resolved),
          groupId,
          dryRun: true,
        });
        if (!outcome.ok) throw await createRefusalError(outcome);
        return dryRunAnswer(outcome.plan, args, resolved.notes);
      }
      return guardedCreate(
        ctx,
        args,
        () => gitlabOrgRowId(userId, groupId),
        resolved => ClassmojiService.classroomCreate.createGitlab({ ...common(resolved), groupId })
      );
    }

    // Github: the caller's own token, looked up for them only.
    const session = await githubSession(userId);
    if (session.state === 'sign_in_required') {
      throw new ToolError('forbidden', GITHUB_SIGN_IN_REQUIRED_MESSAGE, 'GITHUB_SIGN_IN_REQUIRED');
    }
    if (session.state === 'sign_in_again') {
      throw new ToolError('forbidden', GITHUB_SIGN_IN_AGAIN_MESSAGE, 'GITHUB_SIGN_IN_AGAIN');
    }
    // The organization, from the caller's own installations list (a read).
    let installations;
    try {
      installations = await ClassmojiService.gitOrganization.listUserInstallations(session.octokit);
    } catch (error: unknown) {
      throw githubReadError(error, 'Could not list the Github app installations.');
    }
    const wanted = (args.github_organization as string).toLowerCase();
    const installation = installations.find(i => i.login.toLowerCase() === wanted);
    if (!installation) {
      throw new ToolError(
        'invalid_params',
        `The Classmoji Github app is not installed on '${args.github_organization}', or you ` +
          'cannot see it there. Install it from setup_url, then retry.',
        'GITHUB_APP_NOT_INSTALLED',
        { setup_url: SETUP_URL }
      );
    }
    const github = { githubToken: session.token, contentRepo: args.content_repo };

    if (args.dry_run) {
      const resolved = await resolveRequest(userId, args);
      const row = await githubOrgRow(installation.provider_id);
      if (!row) {
        return unrecordedOrganizationAnswer(
          userId,
          installation.login,
          resolved.importConfig,
          resolved.notes
        );
      }
      const outcome = await ClassmojiService.classroomCreate.createGithub({
        ...common(resolved),
        ...github,
        gitOrgId: row.id,
        dryRun: true,
      });
      if (!outcome.ok) throw await createRefusalError(outcome);
      return dryRunAnswer(outcome.plan, args, resolved.notes);
    }

    return guardedCreate(
      ctx,
      args,
      async () => (await githubOrgRow(installation.provider_id))?.id ?? null,
      async resolved => {
        let row = await githubOrgRow(installation.provider_id);
        if (!row) {
          // Just installed, and not recorded yet: recorded as the web's create
          // page records it on load, then read again.
          await ClassmojiService.gitOrganization.syncUserInstallations(session.octokit);
          row = await githubOrgRow(installation.provider_id);
        }
        if (!row) {
          throw new ToolError('internal', `Could not record ${installation.login}. Try again.`);
        }
        return ClassmojiService.classroomCreate.createGithub({
          ...common(resolved),
          ...github,
          gitOrgId: row.id,
        });
      }
    );
  },
};

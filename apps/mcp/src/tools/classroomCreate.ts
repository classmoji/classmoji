/**
 * Creating a classroom from an MCP client, with an optional import from a
 * classroom the caller owns or teaches: the web's create wizard
 * (apps/webapp `_user.create-classroom`), through the same services.
 *
 * - `classroom_create_options` (read): what the caller can create with: their
 *   Github organizations and the app's state on each, their Gitlab groups,
 *   the classrooms they may import from, their plan's active-class allowance,
 *   and the wizard's import defaults.
 *
 * No classroom is involved (`roles: null`): every read is scoped to the
 * session user (their own Github token, their own Gitlab connection, their
 * own memberships), and every id a create uses is resolved on the server from
 * those lists. Reading one's own options writes no audit row. Hidden from Ask
 * Moji and refused under View as (`refuseAgentOrViewAs`).
 */

import getPrisma from '@classmoji/database';
import { ClassmojiService, GitHubProvider } from '@classmoji/services';
import { readViewerOrganizations } from '@classmoji/services/github-org-admin';
import { z } from 'zod';
import { WEBAPP_URL } from '../config.ts';
import { ToolError } from '../mcp/errors.ts';
import type { ToolDefinition } from '../mcp/registry.ts';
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

/**
 * The caller's own Github session: their stored token (refreshed when due),
 * looked up for `userId` only, and asked of Github once. A token Github
 * refuses is cleared. Any other failure to reach Github throws.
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
    throw new ToolError(
      'internal',
      'Could not reach Github. Try again shortly.',
      'GITHUB_UNREACHABLE',
      undefined,
      {
        cause: error,
      }
    );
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
      .map(org => ({ login: org.login, app: 'not_installed' as const, admin: true })),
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
      picked = referenced.find(entry => entry.ref === args.source);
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
          full_path: group.full_path,
          name: group.name,
        })),
        error: gitlab.error,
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

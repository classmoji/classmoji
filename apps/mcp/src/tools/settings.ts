/**
 * Classroom settings tools — classroom_settings_update /
 * classroom_status_update / org_repo_settings_update.
 *
 * ROUTE-DERIVED TIER: OWNER only for all three.
 *   - admin.$class.settings.general / .content / .grades / .quizzes →
 *     assertClassroomAccess allowedRoles ['OWNER']
 *   - api.classrooms.$id.status / api.classrooms.$id.archive → ['OWNER']
 *   - admin.$class.settings.repos → ['OWNER']
 *
 * WHAT IS PASSED: `ClassmojiService.classroom.updateClassroomSettings` saves
 * exactly the settings columns its caller names, so each caller chooses them:
 * the web actions pick each tab's fields from the request body, and every
 * handler here builds its object field by field from validated arguments
 * (the display and feature switches, the token and late-penalty rates, grade
 * visibility and release, the default page, theme, time zone and Ask Moji
 * instructions, as the schema below lists them) and passes that. API keys,
 * models and any column not in the schema are never among them (keys and
 * models are set on the web AI settings tab). The classroom row gets `name`,
 * mirroring the web route's PROFILE_FIELDS, and `code_exercises_enabled`, as
 * the Content settings tab does, which keeps `slug` and `git_org_id` out of
 * reach. The GitHub organization settings go through the same
 * `ClassmojiService.orgRepoSettings.updateOrgRepoSettings` as the web route
 * and run with the caller's own GitHub account. The services write the audit
 * rows (`serviceActor`), except the code exercises switch: this tool writes
 * that one, as the web action writes its own.
 *
 * Responses echo only the fields the tool itself set — never the service
 * return, which carries the raw settings row (API keys included).
 */

import {
  ClassmojiService,
  ClassroomSettingsEntitlementError,
  ClassroomSettingsValidationError,
  OrgRepoSettingsError,
} from '@classmoji/services';
import { codeExercisesConfigured } from '@classmoji/services/code-exercises';
import { INSTRUCTIONS_MAX_CHARS } from '@classmoji/utils/ask-moji/limits';
import { z } from 'zod';
import { ToolError } from '../mcp/errors.ts';
import type { ToolDefinition } from '../mcp/registry.ts';
import {
  loadPageInClassroom,
  noteServiceAudit,
  ok,
  OWNER_ONLY,
  requireClassroomCtx,
  serviceActor,
  viewingAs,
  writeAudit,
} from './shared.ts';

/**
 * Classroom theme keys. Source of truth is the webapp's
 * apps/webapp/app/constants/themes.ts (CLASSROOM_THEMES); duplicated as a
 * literal here rather than imported, because apps/mcp does not depend on
 * apps/webapp. Adding a theme there means adding it here.
 */
const THEME_KEYS = ['classic', 'stone', 'lavender', 'sand', 'peach'] as const;

/**
 * The longest raw `syllabus_bot_instructions` the schema takes. The real cap,
 * INSTRUCTIONS_MAX_CHARS, applies after trimming (the service's
 * normalizeInstructionsSetting, as on the web), so text padded with whitespace
 * that the web would store is not refused here; this only bounds the input.
 */
const INSTRUCTIONS_RAW_MAX_CHARS = INSTRUCTIONS_MAX_CHARS * 2;

/** The settings columns this tool may write, in database vocabulary. */
interface SafeSettingsUpdate {
  show_modules?: boolean;
  show_pages?: boolean;
  show_repos?: boolean;
  slides_enabled?: boolean;
  syllabus_bot_enabled?: boolean;
  quizzes_enabled?: boolean;
  recent_viewers_enabled?: boolean;
  recently_viewed_enabled?: boolean;
  default_tokens_per_hour?: number;
  late_penalty_points_per_hour?: number;
  show_grades_to_students?: boolean;
  final_grades_released?: boolean;
  default_student_page?: string;
  theme?: string;
  timezone?: string | null;
  syllabus_bot_instructions?: string | null;
  learner_name_display?: 'full' | 'first_initial' | null;
}

interface ClassroomSettingsUpdateArgs {
  classroom: string;
  name?: string;
  show_modules?: boolean;
  show_pages?: boolean;
  show_repos?: boolean;
  slides_enabled?: boolean;
  syllabus_bot_enabled?: boolean;
  quizzes_enabled?: boolean;
  recent_viewers_enabled?: boolean;
  recently_viewed_enabled?: boolean;
  default_tokens_per_hour?: number;
  late_penalty_points_per_hour?: number;
  show_grades_to_students?: boolean;
  final_grades_released?: boolean;
  default_student_page?: string;
  theme?: (typeof THEME_KEYS)[number];
  timezone?: string | null;
  syllabus_bot_instructions?: string | null;
  learner_name_display?: 'full' | 'first_initial';
  code_exercises_enabled?: boolean;
}

export const classroomSettingsUpdateTool: ToolDefinition<ClassroomSettingsUpdateArgs> = {
  name: 'classroom_settings_update',
  annotations: { destructive: false, openWorld: false },
  title: 'Update classroom settings',
  description:
    'Updates classroom settings: the display name, feature toggles (modules, pages, repos, ' +
    'slides, Ask Moji, quizzes, code exercises, recent viewers, recently viewed), token and late-penalty defaults, the student ' +
    'landing page, the theme, the Ask Moji instructions, and how learner names show. Owner only. Provide at least one ' +
    'field; omitted fields are left alone. Turning a feature off hides it from students but ' +
    'deletes nothing. show_grades_to_students shows each student an estimated grade from ' +
    'released grades on their dashboard and in my_grades. final_grades_released shows every ' +
    'student their final grade there instead (the gradebook letter, overrides included); false ' +
    'hides it. default_student_page takes "dashboard", "repositories", or "page:{pageId}" (a ' +
    'published page in this classroom, or students fall back to the dashboard). timezone is the course IANA zone (e.g. "America/New_York"; null clears it) ' +
    'that deadlines are shown in. syllabus_bot_instructions is your guidance to Ask Moji (at ' +
    `most ${INSTRUCTIONS_MAX_CHARS} characters after trimming; null or blank clears it); only owners can read ` +
    'it (ask_moji_settings_get). learner_name_display: how learner names show to other ' +
    'learners, "full" or "first_initial" (first name and last initial; the default for a ' +
    'Coursera course). AI provider keys and the Ask Moji and quiz model and effort ' +
    'settings are not editable here; those are managed in the web app.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    name: z.string().trim().min(1).max(200).optional().describe('Classroom display name'),
    show_modules: z.boolean().optional().describe('Show the modules section to students'),
    show_pages: z.boolean().optional().describe('Show course pages to students'),
    show_repos: z.boolean().optional().describe('Show repositories to students'),
    slides_enabled: z.boolean().optional().describe('Enable the slides feature'),
    syllabus_bot_enabled: z
      .boolean()
      .optional()
      .describe('Enable Ask Moji, the AI course assistant; turning it on requires Pro'),
    quizzes_enabled: z
      .boolean()
      .optional()
      .describe('Enable AI quizzes; turning them on requires Pro'),
    recent_viewers_enabled: z
      .boolean()
      .optional()
      .describe('Show who recently viewed each page in the navbar'),
    recently_viewed_enabled: z
      .boolean()
      .optional()
      .describe("Show each member their own 'recently viewed' list on the dashboard"),
    default_tokens_per_hour: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Extension-token cost per extension hour on every assignment without its own ' +
          'tokens_per_hour. Changing it reprices those assignments immediately, including ' +
          'past ones; 0 turns extensions off for them'
      ),
    late_penalty_points_per_hour: z
      .number()
      .min(0)
      .optional()
      .describe('Grade points deducted per late hour'),
    show_grades_to_students: z
      .boolean()
      .optional()
      .describe('Show students their estimated course grade (released grades only)'),
    final_grades_released: z
      .boolean()
      .optional()
      .describe("Release (true) or hide (false) every student's final letter grade"),
    default_student_page: z
      .string()
      .optional()
      .describe("Student landing page: 'dashboard', 'repositories', or 'page:{pageId}'"),
    theme: z.enum(THEME_KEYS).optional().describe('Classroom color theme'),
    timezone: z
      .string()
      .max(64)
      .nullable()
      .optional()
      .describe("Course IANA time zone, e.g. 'America/New_York'; null clears it"),
    syllabus_bot_instructions: z
      .string()
      .max(INSTRUCTIONS_RAW_MAX_CHARS)
      .nullable()
      .optional()
      .describe('Owner instructions for Ask Moji; null or blank clears them'),
    learner_name_display: z
      .enum(['full', 'first_initial'])
      .optional()
      .describe("Learner names shown to other learners: 'full' or 'first_initial'"),
    code_exercises_enabled: z
      .boolean()
      .optional()
      .describe(
        'Let readers run the code exercises on pages and slides; false shows the code only. ' +
          'Turning it on is refused where the server has no place to run code'
      ),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    // Build the settings payload EXPLICITLY, key by key. Nothing that is not
    // named here can reach classroom_settings — including the API-key columns
    // updateSettings would happily write.
    const settings: SafeSettingsUpdate = {};
    const set = <K extends keyof SafeSettingsUpdate>(
      key: K,
      value: SafeSettingsUpdate[K] | undefined
    ) => {
      if (value !== undefined) settings[key] = value;
    };
    set('show_modules', args.show_modules);
    set('show_pages', args.show_pages);
    set('show_repos', args.show_repos);
    set('slides_enabled', args.slides_enabled);
    set('syllabus_bot_enabled', args.syllabus_bot_enabled);
    set('quizzes_enabled', args.quizzes_enabled);
    set('recent_viewers_enabled', args.recent_viewers_enabled);
    set('recently_viewed_enabled', args.recently_viewed_enabled);
    set('default_tokens_per_hour', args.default_tokens_per_hour);
    set('late_penalty_points_per_hour', args.late_penalty_points_per_hour);
    set('show_grades_to_students', args.show_grades_to_students);
    set('final_grades_released', args.final_grades_released);
    set('theme', args.theme);

    // Validated (and canonicalized) up front with the service's own rule, so a
    // bad zone is a clean invalid_params and the echo below shows what is stored.
    if (args.timezone !== undefined) {
      try {
        settings.timezone = ClassmojiService.classroom.normalizeTimeZoneSetting(args.timezone);
      } catch (error: unknown) {
        if (error instanceof ClassroomSettingsValidationError) {
          throw new ToolError('invalid_params', error.message, error.code);
        }
        throw error;
      }
    }

    // The owner's Ask Moji instructions, by the service's own rule (trimmed,
    // blank = cleared, length-capped) so a refusal is a clean invalid_params.
    // Only the field name is audited below, never the text.
    if (args.syllabus_bot_instructions !== undefined) {
      try {
        settings.syllabus_bot_instructions =
          ClassmojiService.classroom.normalizeInstructionsSetting(args.syllabus_bot_instructions);
      } catch (error: unknown) {
        if (error instanceof ClassroomSettingsValidationError) {
          throw new ToolError('invalid_params', error.message, error.code);
        }
        throw error;
      }
    }

    // How learners' names show to other learners, by the service's own rule,
    // as the web Settings page saves it.
    if (args.learner_name_display !== undefined) {
      try {
        settings.learner_name_display =
          ClassmojiService.classroom.normalizeLearnerNameDisplaySetting(args.learner_name_display);
      } catch (error: unknown) {
        if (error instanceof ClassroomSettingsValidationError) {
          throw new ToolError('invalid_params', error.message, error.code);
        }
        throw error;
      }
    }

    if (args.default_student_page !== undefined) {
      const target = args.default_student_page;
      if (target === 'dashboard' || target === 'repositories') {
        settings.default_student_page = target;
      } else if (target.startsWith('page:')) {
        // S1: the referenced page must live in the authorized classroom, so a
        // landing page cannot be pointed at another classroom's content.
        const page = await loadPageInClassroom(target.slice('page:'.length), ctx);
        settings.default_student_page = `page:${page.id}`;
      } else {
        throw new ToolError(
          'invalid_params',
          "default_student_page must be 'dashboard', 'repositories', or 'page:{pageId}'"
        );
      }
    }

    const saves = Object.keys(settings);
    if (args.name !== undefined) saves.push('name');
    const exercises = args.code_exercises_enabled;
    const changed = exercises === undefined ? saves : [...saves, 'code_exercises_enabled'];
    if (changed.length === 0) {
      throw new ToolError('invalid_params', 'Provide at least one setting to update');
    }
    // As the Content settings tab: off always, on only where code can run.
    // Asked before anything is saved.
    if (exercises && !codeExercisesConfigured()) {
      throw new ToolError(
        'invalid_params',
        'Code exercises are not available on this server.',
        'CODE_EXERCISES_UNAVAILABLE'
      );
    }

    // One save, recorded by the service as one row when something changed:
    // settings BEFORE the classroom row (`updateSettings`' Pro refusal throws
    // before `name` is written), and the Classroom row itself `name` ONLY,
    // mirroring the web route's PROFILE_FIELDS whitelist (slug is the key in
    // every URL and two HMAC credentials; git_org_id would move the classroom
    // to another org).
    try {
      if (saves.length > 0) {
        const { audit } = await ClassmojiService.classroom.updateClassroomSettings(
          classroom.classroomId,
          {
            ...(Object.keys(settings).length > 0 ? { settings } : {}),
            ...(args.name !== undefined ? { classroom: { name: args.name } } : {}),
          },
          serviceActor(ctx, 'classroom_settings_update')
        );
        noteServiceAudit(ctx, audit);
      }
    } catch (error: unknown) {
      if (error instanceof ClassroomSettingsEntitlementError) {
        throw new ToolError('forbidden', error.message, 'PRO_REQUIRED');
      }
      // The service's own checks (the start page among them: the same rule
      // as the web Settings page) answer as invalid input.
      if (error instanceof ClassroomSettingsValidationError) {
        throw new ToolError('invalid_params', error.message, error.code);
      }
      throw error;
    }

    // The switch is a column of the classroom row, with the web action's row:
    // the same resource and fields, and nothing when it is already so.
    const wasOn = classroom.classroom?.code_exercises_enabled === true;
    if (exercises !== undefined && exercises !== wasOn) {
      await ClassmojiService.classroom.update(classroom.classroomId, {
        code_exercises_enabled: exercises,
      });
      await writeAudit(ctx, {
        resource_type: 'CONTENT_SETTINGS',
        resource_id: classroom.classroomId,
        action: 'UPDATE',
        data: {
          tool: 'classroom_settings_update',
          field: 'code_exercises_enabled',
          from: wasOn,
          value: exercises,
        },
      });
    }

    // Echo the validated values we just wrote — never the service return, which
    // carries the raw settings row (API keys included).
    return ok({
      success: true,
      updated_fields: changed,
      settings: {
        ...settings,
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(exercises !== undefined ? { code_exercises_enabled: exercises } : {}),
      },
    });
  },
};

interface ClassroomStatusUpdateArgs {
  classroom: string;
  status?: 'ACTIVE' | 'LOCKED' | 'UNPUBLISHED';
  is_archived?: boolean;
}

export const classroomStatusUpdateTool: ToolDefinition<ClassroomStatusUpdateArgs> = {
  name: 'classroom_status_update',
  // Sets one or two columns; setting the same value twice is a no-op.
  annotations: { destructive: false, idempotent: true, openWorld: false },
  title: 'Update classroom status or archive flag',
  description:
    'Sets the classroom lifecycle status and/or its archive flag. Owner only. Provide at least ' +
    'one. status: ACTIVE = normal; LOCKED = read-only for everyone except the owner (members ' +
    'can still browse the class, they just cannot change anything); UNPUBLISHED = hidden from ' +
    'everyone except the owner. is_archived groups the class separately on the owner dashboard ' +
    'and takes its public class site offline; it changes nobody’s access. To archive a ' +
    'finished class, set status LOCKED and is_archived true together. On the Free plan a class ' +
    "counts as its plan owner's one active class while its status is ACTIVE (is_archived does " +
    'not change that), so setting status ACTIVE can be refused with forbidden when the plan ' +
    'owner already has an active class; archive that one first or upgrade to Pro. Nothing here ' +
    'deletes data, and each change is reversible with another call.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    status: z
      .enum(['ACTIVE', 'LOCKED', 'UNPUBLISHED'])
      .optional()
      .describe('Lifecycle status: ACTIVE, LOCKED (read-only), or UNPUBLISHED (hidden)'),
    is_archived: z
      .boolean()
      .optional()
      .describe(
        'Archive flag: dashboard grouping and public class site offline, no access change, ' +
          'does not free the Free-plan active-class slot'
      ),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    // Explicit two-column payload; the whole args object never reaches Prisma.
    const updates: { status?: 'ACTIVE' | 'LOCKED' | 'UNPUBLISHED'; is_archived?: boolean } = {};
    if (args.status !== undefined) updates.status = args.status;
    if (args.is_archived !== undefined) updates.is_archived = args.is_archived;

    const fields = Object.keys(updates);
    if (fields.length === 0) {
      throw new ToolError('invalid_params', 'Provide status and/or is_archived');
    }

    // The owner is exempt from the registry's mutation gate, so the owner of a
    // LOCKED classroom can still call this to unlock it — the same semantics
    // the web status route has. The lifecycle service applies the Free plan's
    // one-active-class rule and writes the audit row, for both surfaces alike.
    let updated;
    try {
      updated = await ClassmojiService.classroomLifecycle.setLifecycle({
        classroomId: classroom.classroomId,
        status: updates.status,
        isArchived: updates.is_archived,
        actorUserId: ctx.viewer.userId,
        tool: 'classroom_status_update',
        ...viewingAs(ctx),
      });
    } catch (error) {
      if (ClassmojiService.classroomLifecycle.isActiveClassroomLimitError(error)) {
        throw new ToolError('forbidden', error.message, undefined, undefined, { refusal: 'plan' });
      }
      if (
        error instanceof Error &&
        (error as { code?: unknown }).code === ClassmojiService.classroomLifecycle.NO_PLAN_OWNER
      ) {
        throw new ToolError('invalid_params', error.message);
      }
      throw error;
    }

    return ok({
      success: true,
      updated_fields: fields,
      status: updated.status,
      is_archived: updated.is_archived,
    });
  },
};

interface OrgRepoSettingsUpdateArgs {
  classroom: string;
  default_repository_permission?: 'none' | 'read' | 'write';
  members_can_create_repositories?: boolean;
  confirm: true;
}

const MCP_GITHUB_SIGN_IN_AGAIN_MESSAGE =
  'Your GitHub sign-in has expired. Sign in to Classmoji on the web again, then retry.';

export const orgRepoSettingsUpdateTool: ToolDefinition<OrgRepoSettingsUpdateArgs> = {
  name: 'org_repo_settings_update',
  // Writes to GitHub, not our database → openWorld. It reaches far outside the
  // classroom the caller was authorized for (every repository in the org, and
  // widening default_repository_permission exposes existing student work), so
  // it is declared destructive and gated on confirm:true.
  annotations: { destructive: true, openWorld: true },
  title: 'Update GitHub organization repository settings',
  description:
    'Updates repository defaults on the GitHub ORGANIZATION this classroom belongs to. Owner ' +
    'only, destructive, requires confirm:true. WARNING: these are ORGANIZATION-WIDE GitHub ' +
    'settings, not classroom settings — they take effect IMMEDIATELY and affect every classroom, ' +
    'every member and every repository in that organization, including other courses hosted ' +
    'there, not just this class. default_repository_permission is the base permission members get ' +
    'on org repos: none (students see only their own or their team’s repos), read (students can ' +
    'read other students’ repos, including existing ones), or write (students can also write to ' +
    'them). members_can_create_repositories lets students create repositories in the org. ' +
    'The change runs with the caller’s own GitHub account, so the caller must be an owner of ' +
    'the GitHub organization; otherwise GitHub refuses it. Confirm with the user which ' +
    'organization is affected before calling. Provide at least one setting.',
  scope: 'write',
  roles: OWNER_ONLY,
  // Tighter than the default bucket: every call is a live GitHub org-settings
  // write — a burst of 5, roughly 3 per minute sustained.
  rateLimit: { capacity: 5, refillPerSecond: 0.05 },
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    default_repository_permission: z
      .enum(['none', 'read', 'write'])
      .optional()
      .describe('Base permission org members get on organization repositories'),
    members_can_create_repositories: z
      .boolean()
      .optional()
      .describe('Whether org members may create repositories'),
    confirm: z
      .literal(true)
      .describe(
        'Must be true — acknowledges the change applies immediately to the whole GitHub ' +
          'organization, not just this classroom'
      ),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    // Strict, closed payload — built from validated values only, so a stray
    // argument never reaches the service (which applies the same whitelist).
    const updates: {
      default_repository_permission?: 'none' | 'read' | 'write';
      members_can_create_repositories?: boolean;
    } = {};
    if (args.default_repository_permission !== undefined) {
      updates.default_repository_permission = args.default_repository_permission;
    }
    if (args.members_can_create_repositories !== undefined) {
      updates.members_can_create_repositories = args.members_can_create_repositories;
    }

    const fields = Object.keys(updates);
    if (fields.length === 0) {
      throw new ToolError(
        'invalid_params',
        'Provide default_repository_permission and/or members_can_create_repositories'
      );
    }

    // The git organization comes from the authorized classroom, never from
    // request input.
    const record = await ClassmojiService.classroom.findById(classroom.classroomId);
    // Organization-wide repository settings are a Github App feature.
    if (record?.git_organization?.provider === 'GITLAB') {
      throw new ToolError('invalid_params', 'Not available for Gitlab classrooms yet.');
    }

    // The caller's own GitHub token (refreshed if needed) — the same source the
    // webapp session uses. GitHub applies the caller's organization role.
    const tokenResult = await ClassmojiService.githubUserToken.getGitHubTokenForUser(
      ctx.viewer.userId
    );

    let result;
    try {
      // The service records the change (REPO_SETTINGS) once GitHub applied it.
      result = await ClassmojiService.orgRepoSettings.updateOrgRepoSettings({
        gitOrganization: record?.git_organization,
        userToken: tokenResult?.token ?? null,
        input: updates,
        classroomId: classroom.classroomId,
        actor: serviceActor(ctx, 'org_repo_settings_update'),
      });
    } catch (error: unknown) {
      if (error instanceof OrgRepoSettingsError) {
        switch (error.code) {
          case 'INVALID_INPUT':
          case 'NO_ORGANIZATION':
          case 'APP_NOT_INSTALLED':
            throw new ToolError('invalid_params', error.message, error.code);
          case 'NO_GITHUB_TOKEN': {
            // GitHub no longer accepts the token: clear the stored one, but only
            // if it is still the token GitHub refused (a token refreshed in the
            // meantime is left alone). A failure here is logged and the sign-in
            // message still goes back. The message points at the web sign-in,
            // since this server cannot run the GitHub sign-in itself.
            const refusedToken = tokenResult?.token;
            if (error.status === 401 && refusedToken) {
              try {
                await ClassmojiService.githubUserToken.clearRevokedTokenForUser(
                  ctx.viewer.userId,
                  refusedToken
                );
              } catch (clearError: unknown) {
                console.error(
                  'Failed to clear a GitHub token GitHub no longer accepts:',
                  clearError
                );
              }
            }
            throw new ToolError('forbidden', MCP_GITHUB_SIGN_IN_AGAIN_MESSAGE, error.code);
          }
          case 'NOT_ORG_OWNER':
            throw new ToolError('forbidden', error.message, error.code);
          case 'RATE_LIMITED':
            throw new ToolError('rate_limited', error.message, error.code);
          default:
            throw new ToolError('internal', error.message, error.code, undefined, {
              cause: error,
            });
        }
      }
      throw error;
    }

    noteServiceAudit(ctx, result.audit);

    return ok({
      success: true,
      organization: result.org,
      updated_fields: fields,
      settings: result.settings,
      message: `Updated organization-wide Github settings for '${result.org}' — this affects every classroom and repository in that organization.`,
    });
  },
};

/**
 * Team tools — team_create / team_delete / team_rename, team_members_add /
 * team_member_remove, team_tag_add / team_tag_remove, and tag_create.
 *
 * ROUTE-DERIVED TIER: the web actions live in
 * apps/webapp/app/routes/admin.$class.teams*, all gated by assertClassroomAccess
 * with allowedRoles ['OWNER'] — OWNER only for all seven. tag_create mirrors the
 * three web `createTag` actions (admin.$class.settings.team — the canonical tag
 * manager — plus the inline ones in admin.$class.repos_.form and
 * admin.$class.assignments), every one gated by requireClassroomAdmin: OWNER
 * only too. Each trims, refuses an empty name and upserts; tag_create does the
 * same through organizationTag.findOrCreate so it can report `created`.
 *
 * Backbone: ClassmojiService.teamAdmin.* (extracted so the web routes and these
 * tools take ONE code path — same precedent as roster.service.ts and
 * staff.service.ts). Two properties of that service matter here:
 *
 *   1. RESOLVE FIRST. Every function looks the team up by (classroom_id,
 *      slug|id) BEFORE anything reaches GitHub, so `team_not_found` always beats
 *      a provider call, and the classroom's own `{slug}-students` /
 *      `-assistants` GitHub teams — which have no local Team row — are
 *      unreachable from this surface.
 *   2. PARTIAL WORK IS REPORTED, NOT SWALLOWED. The bulk operations hand back
 *      per-item `failed` lists; these tools surface every one of them.
 *
 * S1: classroomId is ALWAYS ctx.classroom.classroomId, never request input, so
 * every lookup inside the service is classroom-scoped already. A team ref that
 * names nothing and one that names another classroom's team both come back as
 * the same scopedNotFound('Team'), so a cross-classroom probe cannot enumerate
 * foreign teams. The same holds for tags (Tag is classroom-scoped) and for the
 * TeamTag rows team_tag_remove resolves.
 *
 * AUDIT: every tool hands the team service (or the tag service) its caller as
 * actor (`serviceActor`); the service writes the TEAMS / TAGS row after what
 * it saved, only when it saved something, and the tool writes none itself.
 *
 * RESPONSES ARE ALLOW-LISTED: team.findByClassroomId returns memberships with
 * full User rows attached (contact PII included), so no service row is ever
 * spread into a response — every payload below is built field by field.
 */

import {
  ClassmojiService,
  TeamServiceError,
  describeTeamFailureReason,
  teamServiceErrorText,
  type TeamFailureReason,
} from '@classmoji/services';
import {
  gitTerms,
  gitUsername,
  studentsWithoutGit,
  teamMembersSkippedNote,
  teamProviderDeleteNote,
  teamProviderSkippedNote,
  type WithGitAccounts,
} from '@classmoji/utils';
import { z } from 'zod';
import { uuidString } from '@classmoji/utils/zod-formats';
import { ToolError } from '../mcp/errors.ts';
import type { ToolContext, ToolDefinition } from '../mcp/registry.ts';
import { orgProvider } from '../resources/shape.ts';
import {
  noteServiceAudit,
  ok,
  OWNER_ONLY,
  requireClassroomCtx,
  scopedNotFound,
  serviceActor,
} from './shared.ts';

/**
 * The fixed sentences for the service's `tag_required` refusal, by the call
 * that met it. The service's own message is never forwarded.
 */
export const TAG_REQUIRED_MESSAGES = {
  create:
    'None of tag_ids is a tag of this classroom, and every team needs at least one. Nothing was created.',
  /** A tag deleted between the service's check and the team's write (a foreign-key violation). */
  create_tag_gone:
    'A tag in tag_ids was deleted while the team was being created. Nothing was created; call again with tags from list_tags.',
  remove: "This is the team's only tag, and every team keeps at least one. Nothing was removed.",
  rule: 'Every team needs at least one tag of this classroom.',
} as const;

/**
 * Map the service's caller-fixable failures onto tool errors.
 *
 * - `team_not_found` / `tag_not_found` → the uniform scopedNotFound: an unknown
 *   ref and another classroom's record are indistinguishable to the caller.
 * - `user_not_found` → a PLAIN not_found: the miss is on a global user lookup,
 *   not on a classroom-scoped record, so there is nothing to leak.
 * - `no_org_configured` → invalid_params with a neutral message of our own; the
 *   service's message embeds the internal classroom id.
 * - `invalid_name` / `reserved_name` / `name_collision` / `name_refused` /
 *   `provider_unsupported` → invalid_params carrying the service's own sentence
 *   (`teamServiceErrorText`): it names the offending team/organization, which
 *   is what the caller needs to fix the call, and every one of those checks
 *   already ran classroom-scoped. `name_refused` never carries Github's text.
 * - `tag_required` → invalid_params with code `tag_required` and a fixed
 *   sentence. The service raises it on two paths that mean different things (a
 *   create with no tag of this classroom, the removal of a team's last tag), so
 *   the calling tool names which one it is.
 * - `classroom_not_found` is unreachable (the id comes from a resolved ctx) and
 *   anything else is returned unchanged for the registry's generic wrapper —
 *   except, on a create, a Prisma foreign-key violation (P2003): a chosen tag
 *   deleted after the service checked it fails the team's write, and the
 *   service has removed the GitHub team again. That is `tag_required` too,
 *   with its own sentence (the webapp's create form maps it the same way).
 */
function mapTeamError(error: unknown, tagRequired?: keyof typeof TAG_REQUIRED_MESSAGES): unknown {
  if (tagRequired === 'create' && isForeignKeyViolation(error)) {
    return new ToolError('invalid_params', TAG_REQUIRED_MESSAGES.create_tag_gone, 'tag_required');
  }
  if (!(error instanceof TeamServiceError)) return error;
  switch (error.code) {
    case 'tag_required':
      return new ToolError(
        'invalid_params',
        TAG_REQUIRED_MESSAGES[tagRequired ?? 'rule'],
        'tag_required'
      );
    case 'team_not_found':
      return scopedNotFound('Team');
    case 'tag_not_found':
      return scopedNotFound('Tag');
    case 'user_not_found':
      return new ToolError('not_found', 'No Classmoji user with that login');
    case 'no_org_configured':
      return new ToolError(
        'invalid_params',
        'This classroom has no linked Github organization or Gitlab group — teams cannot be managed'
      );
    case 'invalid_name':
    case 'reserved_name':
    case 'name_collision':
    case 'name_refused':
    case 'provider_unsupported':
      return new ToolError('invalid_params', teamServiceErrorText(error));
    default:
      return error;
  }
}

/** A Prisma foreign-key violation (P2003), matched by code (the client class isn't imported here). */
const isForeignKeyViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2003';

// ─── Shared shapes + helpers ────────────────────────────────────────────────

/** The subset of team.findByClassroomId we read (of the memberships, user ids only). */
interface TeamRecord {
  id: string;
  name: string;
  slug: string;
  is_visible: boolean;
  tags?: Array<{ id: string; tag_id: string; tag?: { id: string; name: string } | null }>;
  memberships?: Array<{ user_id: string }>;
}

/**
 * Resolve a team by slug OR id inside the authorized classroom (S1), the same
 * way the service does, and hand back its tag rows.
 *
 * Two tools need the team id for their audit row before the service call
 * (addTeamMembers/addTeamTags return only per-item results), and team_tag_remove
 * needs the TeamTag row id, which list_teams does not expose. The service still
 * re-resolves the team itself, so this stays a lookup — the mutation path is
 * unchanged. A team deleted between this lookup and the service call simply
 * surfaces as the mapped `team_not_found`.
 */
async function resolveTeamInClassroom(ref: string, ctx: ToolContext): Promise<TeamRecord> {
  const classroom = requireClassroomCtx(ctx);
  const teams = (await ClassmojiService.team.findByClassroomId(
    classroom.classroomId
  )) as TeamRecord[];
  const team = teams.find(t => t.id === ref) ?? teams.find(t => t.slug === ref);
  if (!team) throw scopedNotFound('Team');
  return team;
}

/**
 * Per-item failures carry the service's CLOSED reason vocabulary, never the
 * raw provider/database message (which the service logs instead). Both the
 * code and its phrase are surfaced: the code is what a caller can branch on,
 * the phrase is what it can repeat to a user.
 */
const describeFailure = (reason: TeamFailureReason) => ({
  error: reason,
  error_description: describeTeamFailureReason(reason),
});

/** Per-tag failure in platform vocabulary (the service uses camelCase). */
const tagFailures = (failed: Array<{ tagId: string; error: TeamFailureReason }>) =>
  failed.map(f => ({ tag_id: f.tagId, ...describeFailure(f.error) }));

/**
 * Normalize a login the way teamAdmin.service does before its case-insensitive
 * lookup, so the membership pre-check accepts exactly what the service accepts.
 */
const normalizeLogin = (login: string) => login.replace('@', '').trim().toLowerCase();

/**
 * The normalized logins of everyone who belongs to the authorized classroom in
 * any role.
 *
 * DELIBERATELY STRICTER THAN THE WEB FORMS, which forward whatever logins they
 * are given: on this surface every login named by a team tool must belong to
 * THIS classroom, so an arbitrary GitHub account can neither be pulled into an
 * organization team nor probed against one.
 */
async function classroomMembers(
  classroomId: string,
  provider: string
): Promise<{ logins: Set<string>; ids: Set<string>; loginById: Map<string, string> }> {
  const memberships = (await ClassmojiService.classroomMembership.findByClassroomId(
    classroomId
  )) as Array<{
    user_id: string;
    user?: (WithGitAccounts & { login?: string | null }) | null;
  }>;
  const logins = new Set<string>();
  // Each member's normalized login, by user id (none for a learner an LMS
  // launch enrolled: they have no login at all).
  const loginById = new Map<string, string>();
  for (const m of memberships) {
    const login = gitUsername(m.user, provider);
    if (!login) continue;
    logins.add(normalizeLogin(login));
    loginById.set(m.user_id, normalizeLogin(login));
  }
  return {
    logins,
    // By id, everyone.
    ids: new Set(memberships.map(m => m.user_id)),
    loginById,
  };
}

/** Whether the tool's classroom is one whose students need no git account (its teams are Classmoji rows). */
const teamsAreLocal = (ctx: ToolContext): boolean =>
  studentsWithoutGit(
    requireClassroomCtx(ctx).classroom as unknown as { students_use_git?: boolean | null }
  );

/**
 * The people a call names, by username and by user id. Where students need no
 * git account a user id given as a login is taken as the id it is.
 */
function splitMemberKeys(
  ctx: ToolContext,
  logins: string[] = [],
  userIds: string[] = []
): { logins: string[]; userIds: string[] } {
  const isId = (key: string) => teamsAreLocal(ctx) && uuidString().safeParse(key).success;
  return {
    logins: logins.filter(key => !isId(key)),
    userIds: [...new Set([...userIds, ...logins.filter(isId)])],
  };
}

const teamRefSchema = z.string().min(1).describe("The team's slug or id (from list_teams)");

const tagIdsSchema = z
  .array(z.string().min(1))
  .max(20)
  .describe('Tag ids to attach, from list_tags (tags must belong to this classroom)');

// ─── team_create ────────────────────────────────────────────────────────────

interface TeamCreateArgs {
  classroom: string;
  name: string;
  is_visible?: boolean;
  tag_ids: string[];
}

export const teamCreateTool: ToolDefinition<TeamCreateArgs> = {
  name: 'team_create',
  // Creates a REAL GitHub team (openWorld). Adds records only — nothing removed.
  annotations: { destructive: false, openWorld: true },
  title: 'Create a team',
  description:
    'Creates a team in the classroom: a real team in the classroom GitHub organization plus its ' +
    'Classmoji record. Owner only. Github derives the slug from the name. A name another ' +
    'team of the Github organization holds gets a class-specific Github name and slug ' +
    '(<slug>-<classroom slug>; the team keeps its name); an existing team is never taken over. ' +
    "A name this classroom already uses (ignoring case), or ending in '-students' / '-assistants' (reserved for " +
    "the classroom's own membership teams), is refused before anything is created. is_visible " +
    'is recorded on the team but no read path currently varies on it: in list_teams a student ' +
    'sees the teams they belong to and the teaching team sees them all, either way. tag_ids is ' +
    'required: every team is created under at least one tag of this classroom (list_tags; make ' +
    'one with tag_create). A tag id from another classroom is reported in tags_failed and the ' +
    'rest are used; if none is a tag of this classroom, nothing is created. Add members ' +
    'afterwards with team_members_add.',
  scope: 'write',
  roles: OWNER_ONLY,
  // Tighter than the default bucket: every call creates a real GitHub team —
  // a burst of 5, roughly 3 per minute sustained.
  rateLimit: { capacity: 5, refillPerSecond: 0.05 },
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    name: z.string().trim().min(1).max(200).describe('Team name'),
    is_visible: z
      .boolean()
      .optional()
      .describe(
        'Stored on the team as a visibility hint (default false). No read path reads it today: ' +
          'list_teams shows a student their own teams regardless of this flag.'
      ),
    tag_ids: tagIdsSchema
      .min(1)
      .describe(
        'At least one tag id from list_tags; every team is created under a tag of this classroom'
      ),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    let result;
    try {
      // classroomId is ALWAYS the authorized classroom, never request input.
      // The service refuses a create with no tag of this classroom
      // (`tag_required`) before anything reaches GitHub.
      result = await ClassmojiService.teamAdmin.createTeam({
        classroomId: classroom.classroomId,
        name: args.name,
        isVisible: args.is_visible ?? false,
        tagIds: args.tag_ids,
        // The service records the create (TEAMS / CREATE) once it is saved.
        actor: serviceActor(ctx, 'team_create'),
      });
    } catch (error) {
      throw mapTeamError(error, 'create');
    }
    noteServiceAudit(ctx, result.audit);

    return ok({
      success: true,
      team: {
        id: result.team.id,
        name: result.team.name,
        slug: result.team.slug,
        is_visible: result.team.isVisible,
      },
      tags_added: result.tagsAdded,
      tags_failed: tagFailures(result.tagsFailed),
    });
  },
};

// ─── team_delete ────────────────────────────────────────────────────────────

interface TeamDeleteArgs {
  classroom: string;
  team: string;
  confirm: true;
  delete_on_github?: boolean;
}

export const teamDeleteTool: ToolDefinition<TeamDeleteArgs> = {
  name: 'team_delete',
  // Deletes the GitHub team AND local records that cascade from it → destructive
  // + openWorld. Requires confirm:true (enforced by the schema).
  annotations: { destructive: true, openWorld: true },
  title: 'Delete a team',
  description:
    "Deletes a team's Classmoji record. Owner only, destructive, requires confirm:true. Its file " +
    'upload submissions (team hand-ins), their files, grades, feedback and comment threads are ' +
    'permanently deleted with it. In a classroom whose students need no git account the team is a ' +
    'Classmoji record only and nothing happens on GitHub. Otherwise GitHub is ' +
    'left alone unless delete_on_github is true, in which case the GitHub team AND its ' +
    "repositories are deleted too. Classmoji's RECORDS of the repos always go: every linked repo record " +
    'is permanently deleted along with the team, and that takes its submissions, grades, grader ' +
    'assignments, regrade requests, token transactions and analytics with it. That history cannot ' +
    'be restored from this surface or any other, so when the team has graded work use team_rename ' +
    '(or remove its members) instead. Team memberships and tag links go too. The response reports ' +
    'repos_deleted — check it against list_repos BEFORE confirming if you are unsure what the ' +
    'team owns. If the team is already gone on GitHub the local record is still removed and ' +
    'removed_from_provider comes back false. With delete_on_github, provider_repos_deleted and ' +
    'provider_repos_left (counts by reason) say which repos went on GitHub and why any were left; ' +
    "provider_team_left true: the team isn't linked to a Github team (no stored id), so no " +
    'Github team was deleted.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    team: teamRefSchema,
    confirm: z
      .literal(true)
      .describe(
        'Must be true — acknowledges the linked repo records (with their grading history) are ' +
          'permanently deleted'
      ),
    delete_on_github: z
      .boolean()
      .optional()
      .describe(
        'Also delete the GitHub team and its repositories (default false: GitHub is untouched)'
      ),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    let result;
    try {
      result = await ClassmojiService.teamAdmin.deleteTeam({
        classroomId: classroom.classroomId,
        slugOrId: args.team,
        deleteOnProvider: args.delete_on_github === true,
        // The service's DELETE row carries the blast radius (repos_deleted,
        // deleted_repo_names): the trail is the only place left that says
        // what the delete cost.
        actor: serviceActor(ctx, 'team_delete'),
      });
    } catch (error) {
      throw mapTeamError(error);
    }
    noteServiceAudit(ctx, result.audit);

    const isGitLab = orgProvider(ctx) === 'GITLAB';
    const { platform, repos } = gitTerms(isGitLab);
    const repoNote =
      result.reposDeleted > 0
        ? ` ${result.reposDeleted} linked repository record(s) were deleted with it, along with ` +
          'their submissions, grades and analytics.'
        : '';

    return ok({
      success: true,
      id: result.id,
      name: result.name,
      slug: result.slug,
      removed_from_provider: result.removedFromProvider,
      repos_deleted: result.reposDeleted,
      deleted_repo_names: result.deletedRepoNames,
      ...(args.delete_on_github
        ? {
            provider_repos_deleted: result.providerReposDeleted,
            provider_repos_left: result.providerReposLeft,
            provider_team_left: result.providerTeamLeft,
          }
        : {}),
      // On the provider, the same note the web Teams page shows: the team
      // deleted or already gone, how many repos went, and why any were left.
      message: args.delete_on_github
        ? `Team '${result.slug}' was removed from Classmoji.${repoNote} ` +
          teamProviderDeleteNote(result, isGitLab)
        : `Team '${result.slug}' was removed from Classmoji; the ${platform} team and ${repos} ` +
          `were left in place.${repoNote}`,
    });
  },
};

// ─── team_rename ────────────────────────────────────────────────────────────

interface TeamRenameArgs {
  classroom: string;
  team: string;
  new_name: string;
}

export const teamRenameTool: ToolDefinition<TeamRenameArgs> = {
  name: 'team_rename',
  // Renames the GitHub team and its repos — an update, nothing is deleted.
  annotations: { destructive: false, openWorld: true },
  title: 'Rename a team',
  description:
    'Renames a team on GitHub and in Classmoji, then renames every linked repository so it ' +
    'carries the new team slug. Owner only, GitHub organizations only. The name the team already ' +
    'has changes nothing (unchanged: true). A name another team in this classroom uses (ignoring ' +
    "case), or one ending in '-students' / '-assistants', is refused " +
    'before the rename runs; a name another team of the Github organization holds gets the ' +
    'class-specific Github name (<slug>-<classroom slug>). A team not linked to a Github team ' +
    "(not_own), or whose Github team was deleted or can't be reached (gone), is renamed in " +
    'Classmoji only, its Github team and repos unchanged, with provider_skipped set. IMPORTANT: repositories are renamed one at a time and any that fail ' +
    'come back in `failed`. Those CANNOT be fixed by running team_rename again — the team already ' +
    'carries the new slug, so a second pass no longer matches the old repository names, and each ' +
    'listed repository has to be renamed by hand on GitHub. Always report `failed` to the user.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    team: teamRefSchema,
    new_name: z.string().trim().min(1).max(200).describe('The new team name'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    let result;
    try {
      result = await ClassmojiService.teamAdmin.renameTeam({
        classroomId: classroom.classroomId,
        slugOrId: args.team,
        newName: args.new_name,
        actor: serviceActor(ctx, 'team_rename'),
      });
    } catch (error) {
      throw mapTeamError(error);
    }
    noteServiceAudit(ctx, result.audit);

    const failed = result.failed.map(f => ({ name: f.name, ...describeFailure(f.error) }));
    return ok({
      success: true,
      team_id: result.teamId,
      new_name: result.newName,
      new_slug: result.newSlug,
      renamed_repos: result.renamedRepos,
      renamed_repo_count: result.renamedRepos.length,
      failed,
      failed_count: failed.length,
      ...(result.providerSkipped ? { provider_skipped: result.providerSkipped } : {}),
      // Surfaced at the top level so a partial rename is not lost in the payload.
      ...(failed.length > 0
        ? {
            warning:
              `${failed.length} repository rename(s) FAILED and cannot be recovered by running ` +
              'team_rename again — rename them by hand on GitHub: ' +
              failed.map(f => f.name).join(', '),
          }
        : {}),
      ...(result.unchanged ? { unchanged: true } : {}),
      message: result.unchanged
        ? 'The team already has that name; nothing was changed.'
        : result.providerSkipped
          ? `Team renamed to '${result.newName}' in Classmoji; its Github team and repositories ` +
            `keep their names. ${teamProviderSkippedNote(result.providerSkipped)}`
          : failed.length > 0
            ? `Team renamed to '${result.newSlug}', but some repositories still carry the old name.`
            : `Team renamed to '${result.newSlug}'.`,
    });
  },
};

// ─── team_members_add ───────────────────────────────────────────────────────

interface TeamMembersAddArgs {
  classroom: string;
  team: string;
  logins?: string[];
  user_ids?: string[];
}

export const teamMembersAddTool: ToolDefinition<TeamMembersAddArgs> = {
  name: 'team_members_add',
  // Adds people to a real GitHub team (openWorld); nothing is removed.
  annotations: { destructive: false, openWorld: true },
  title: 'Add members to a team',
  description:
    'Adds people to a team by GitHub username (logins) or user id (user_ids: the id of a ' +
    'get_roster row), on GitHub and in Classmoji. Owner only. Every person must already be a ' +
    'member of THIS classroom in some role; the whole call is refused, naming them, if any is ' +
    'not. Someone with no git account (an LMS learner) can only be named by id and joins in ' +
    'Classmoji only (no_git_account_user_ids, when newly added); in a classroom whose students ' +
    'need no git account every team is a Classmoji record only, and logins also takes ids. Members are added one at a ' +
    'time and throttled; each is reported in succeeded_user_ids (with a login in succeeded) ' +
    'or failed, and one failure does not stop the rest. Re-adding an ' +
    'existing member is a no-op. A team not linked to a Github team (not_own), or whose ' +
    "Github team was deleted or can't be reached (gone), gets them in Classmoji only, with " +
    'provider_skipped set; if it went partway through, provider_skipped_logins names the ' +
    'logins added in Classmoji only.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    team: teamRefSchema,
    logins: z
      .array(z.string().min(1).max(100))
      .max(100)
      .optional()
      .describe('GitHub usernames to add; each must be a member of this classroom'),
    user_ids: z
      .array(uuidString())
      .max(100)
      .optional()
      .describe('User ids to add (get_roster); each must be a member of this classroom'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    // S1: resolve the team inside the authorized classroom first, so an
    // unknown/foreign ref is the uniform not_found before anything else runs,
    // and the response can name the team (addTeamMembers returns no team id).
    const team = await resolveTeamInClassroom(args.team, ctx);

    const { logins: argLogins, userIds } = splitMemberKeys(ctx, args.logins, args.user_ids);
    if (argLogins.length + userIds.length === 0) {
      throw new ToolError('invalid_params', 'Name at least one person: logins or user_ids.');
    }

    // Every login and id must resolve to a member of THIS classroom (any role)
    // or the whole call is refused — see classroomMembers.
    const members = await classroomMembers(classroom.classroomId, orgProvider(ctx));

    // Dedupe on the same normalized key the service matches on, so 'Ada' and
    // '@ada' do not cost two throttled provider calls; a member also named by
    // id is added by id only, so one person named both ways counts once
    // toward the cap (as on the web).
    const namedById = new Set(userIds.map(id => members.loginById.get(id)));
    const requested = new Map<string, string>();
    for (const login of argLogins) {
      const key = normalizeLogin(login);
      if (key && !requested.has(key) && !namedById.has(key)) requested.set(key, login);
    }
    if (requested.size + userIds.length > 100) {
      throw new ToolError('invalid_params', 'At most 100 people per call (logins and user_ids).');
    }

    const notMembers = [...requested].filter(([key]) => !members.logins.has(key));
    const idsNotMembers = userIds.filter(id => !members.ids.has(id));
    if (notMembers.length > 0 || idsNotMembers.length > 0) {
      const logins = notMembers.map(([, original]) => original);
      throw new ToolError(
        'invalid_params',
        `Not a member of this classroom: ${[...logins, ...idsNotMembers].join(', ')} — add ` +
          'them to the classroom first (roster_add_student, or staff_add and they accept). No ' +
          'one was added to the team.',
        undefined,
        { logins, ...(idsNotMembers.length > 0 ? { user_ids: idsNotMembers } : {}) }
      );
    }

    let result;
    try {
      result = await ClassmojiService.teamAdmin.addTeamMembers({
        classroomId: classroom.classroomId,
        slugOrId: args.team,
        logins: [...requested.values()],
        userIds,
        // Recorded by the service when it added at least one member (with
        // their user ids); a call that added nobody records nothing.
        actor: serviceActor(ctx, 'team_members_add'),
      });
    } catch (error) {
      throw mapTeamError(error);
    }
    noteServiceAudit(ctx, result.audit);

    return ok({
      success: true,
      team_id: team.id,
      team_slug: team.slug,
      succeeded: result.succeeded.flatMap(s => (s.login ? [s.login] : [])),
      succeeded_user_ids: result.succeeded.map(s => s.user_id),
      succeeded_count: result.succeeded.length,
      failed: result.failed.map(f => ({
        login: f.login,
        ...(f.user_id ? { user_id: f.user_id } : {}),
        ...describeFailure(f.error),
      })),
      failed_count: result.failed.length,
      ...(result.noGitAccountUserIds.length > 0
        ? { no_git_account_user_ids: result.noGitAccountUserIds }
        : {}),
      ...(result.providerSkipped
        ? {
            provider_skipped: result.providerSkipped,
            // Only when some logins reached Github before its team went.
            ...(result.providerAdded.length > 0
              ? { provider_skipped_logins: result.providerSkippedLogins }
              : {}),
            message: teamMembersSkippedNote(
              result.providerSkipped,
              result.providerSkippedLogins,
              result.providerAdded.length
            ),
          }
        : {}),
    });
  },
};

// ─── team_member_remove ─────────────────────────────────────────────────────

interface TeamMemberRemoveArgs {
  classroom: string;
  team: string;
  login?: string;
  user_id?: string;
}

export const teamMemberRemoveTool: ToolDefinition<TeamMemberRemoveArgs> = {
  name: 'team_member_remove',
  // Removes a membership on GitHub and locally → destructive + openWorld, but
  // repeating the call changes nothing further → idempotent.
  annotations: { destructive: true, idempotent: true, openWorld: true },
  title: 'Remove a member from a team',
  description:
    'Removes one person from a team, on GitHub and in Classmoji (in ' +
    'Classmoji only where students need no git account). Owner only. Name them by login ' +
    'or user_id (an LMS learner has no login); they must be a member of THIS classroom in some ' +
    'role (get_roster and list_teaching_team show who is), or, by user_id, still on this team ' +
    '(list_teams); anyone else is refused. This only drops the team membership — it does not remove them from ' +
    'the classroom or the GitHub organization, and no repository is deleted; they simply lose the ' +
    'access the team granted. Idempotent: if they were not a member of the team, the call still ' +
    'succeeds and reports removed:false. A team not linked to a Github team (not_own), or ' +
    "whose Github team was deleted or can't be reached (gone), loses them in Classmoji only, " +
    'with provider_skipped set.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    team: teamRefSchema,
    login: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe('The member GitHub username; must be a member of this classroom'),
    user_id: uuidString()
      .optional()
      .describe('The member user id (alternative to login); must be a member of this classroom'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    // Same order as team_members_add: the team is resolved inside the
    // authorized classroom first (S1), then the login is checked against
    // classroom membership.
    const team = await resolveTeamInClassroom(args.team, ctx);

    // ONE uniform refusal for both "no such Classmoji user" and "not in this
    // classroom": without it the tool's two error shapes would differ, and the
    // service's own user_not_found would answer a question about who exists on
    // the platform. That branch of mapTeamError stays as a backstop.
    if ((args.login === undefined) === (args.user_id === undefined)) {
      throw new ToolError('invalid_params', 'Name the member by exactly one of login or user_id.');
    }
    const members = await classroomMembers(classroom.classroomId, orgProvider(ctx));
    const named = args.login ?? args.user_id!;
    const keys = splitMemberKeys(
      ctx,
      args.login === undefined ? [] : [args.login],
      args.user_id === undefined ? [] : [args.user_id]
    );
    const userId = keys.userIds[0];
    // By id, also someone still on this team who has left the classroom (team
    // rows outlive a roster removal), as the web's team page allows.
    const isMember =
      userId !== undefined
        ? members.ids.has(userId) || (team.memberships ?? []).some(m => m.user_id === userId)
        : members.logins.has(normalizeLogin(args.login!));
    if (!isMember) {
      throw new ToolError(
        'invalid_params',
        `Not a member of this classroom: ${named} — nobody was removed from the team.`,
        undefined,
        userId !== undefined ? { user_ids: [userId] } : { logins: [named] }
      );
    }

    let result;
    try {
      result = await ClassmojiService.teamAdmin.removeTeamMember({
        classroomId: classroom.classroomId,
        slugOrId: args.team,
        ...(userId !== undefined ? { userId } : { login: args.login! }),
        // Recorded by the service when a membership row was removed or the
        // provider removal ran.
        actor: serviceActor(ctx, 'team_member_remove'),
      });
    } catch (error) {
      throw mapTeamError(error);
    }
    noteServiceAudit(ctx, result.audit);

    const who = result.login ?? 'The member';
    return ok({
      success: true,
      team_id: result.teamId,
      login: result.login,
      user_id: result.userId,
      removed: result.removed,
      ...(result.providerSkipped ? { provider_skipped: result.providerSkipped } : {}),
      message: result.providerSkipped
        ? `${result.removed ? `${who} was removed from the team.` : `${who} held no membership on this team.`} ` +
          teamProviderSkippedNote(result.providerSkipped)
        : result.removed
          ? `${who} was removed from the team.`
          : teamsAreLocal(ctx)
            ? `${who} held no membership on this team.`
            : `${who} held no membership row on this team — the Github team membership was cleared anyway.`,
    });
  },
};

// ─── tag_create ─────────────────────────────────────────────────────────────

/**
 * The longest tag name tag_create accepts. The column is unbounded text and no
 * web tag form caps it; this is a sanity bound for an agent-supplied value, far
 * above any tag name in use.
 */
export const TAG_NAME_MAX_LENGTH = 100;

interface TagCreateArgs {
  classroom: string;
  name: string;
}

export const tagCreateTool: ToolDefinition<TagCreateArgs> = {
  name: 'tag_create',
  // Inserts one row or finds the existing one (the web's upsert semantics);
  // repeating the call changes nothing further → idempotent. No provider call.
  annotations: { destructive: false, idempotent: true, openWorld: false },
  title: 'Create a tag',
  description:
    'Creates a classroom tag (Classmoji only — nothing is written to GitHub), as Settings → Team ' +
    'does. Owner only. Tags group teams: attach one with team_tag_add or team_create, and point ' +
    'an instructor-assigned GROUP repo at it with repo_create / repo_update tag_id. The name is ' +
    "trimmed; names are case-sensitive, so 'Frontend' and 'frontend' are two tags. If the " +
    'classroom already has a tag with this exact name, that tag is returned with created:false ' +
    'and nothing changes. Returns { tag: {id, name}, created }.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    name: z
      .string()
      .trim()
      .min(1)
      .max(TAG_NAME_MAX_LENGTH)
      .describe(`Tag name (trimmed, 1–${TAG_NAME_MAX_LENGTH} characters, case-sensitive)`),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    // zod trims on the wire; trim again so a direct handler call (and any
    // future caller bypassing the schema) cannot mint 'A' and 'A ' as two tags.
    const name = args.name.trim();
    if (!name || name.length > TAG_NAME_MAX_LENGTH) {
      throw new ToolError(
        'invalid_params',
        `Tag name must be 1–${TAG_NAME_MAX_LENGTH} characters after trimming`
      );
    }

    // classroomId is ALWAYS the authorized classroom, never request input.
    // The service records a created tag; one that already existed is not a
    // change and records nothing.
    const { tag, created, audit } = await ClassmojiService.organizationTag.findOrCreate(
      classroom.classroomId,
      name,
      serviceActor(ctx, 'tag_create')
    );
    noteServiceAudit(ctx, audit);

    return ok({
      success: true,
      created,
      tag: { id: tag.id, name: tag.name },
      message: created
        ? `Tag '${tag.name}' created.`
        : `Tag '${tag.name}' already existed — nothing changed.`,
    });
  },
};

// ─── team_tag_add ───────────────────────────────────────────────────────────

interface TeamTagAddArgs {
  classroom: string;
  team: string;
  tag_ids: string[];
}

export const teamTagAddTool: ToolDefinition<TeamTagAddArgs> = {
  name: 'team_tag_add',
  // Database-only link rows: no provider call, and re-attaching an already
  // attached tag is a no-op that still reports it as added → idempotent.
  annotations: { destructive: false, idempotent: true, openWorld: false },
  title: 'Attach tags to a team',
  description:
    'Attaches classroom tags to a team (Classmoji only — nothing is written to GitHub). Owner ' +
    'only. Tags group teams for assignment distribution. Tag ids come from list_tags (create one ' +
    'with tag_create) and must belong to this classroom; ' +
    'ones that do not are reported in failed while the rest are still attached. Attaching a tag ' +
    'the team already has is a no-op and counts as added.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    team: teamRefSchema,
    tag_ids: tagIdsSchema.min(1),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    // S1: same reason as team_members_add — addTeamTags returns per-tag
    // results only, with no team id for the response.
    const team = await resolveTeamInClassroom(args.team, ctx);

    let result;
    try {
      result = await ClassmojiService.teamAdmin.addTeamTags({
        classroomId: classroom.classroomId,
        slugOrId: args.team,
        tagIds: args.tag_ids,
        // Recorded by the service when it attached at least one tag.
        actor: serviceActor(ctx, 'team_tag_add'),
      });
    } catch (error) {
      throw mapTeamError(error);
    }
    noteServiceAudit(ctx, result.audit);

    return ok({
      success: true,
      team_id: team.id,
      team_slug: team.slug,
      added: result.added,
      added_count: result.added.length,
      failed: tagFailures(result.failed),
      failed_count: result.failed.length,
    });
  },
};

// ─── team_tag_remove ────────────────────────────────────────────────────────

interface TeamTagRemoveArgs {
  classroom: string;
  team: string;
  tag_name?: string;
  tag_id?: string;
}

export const teamTagRemoveTool: ToolDefinition<TeamTagRemoveArgs> = {
  name: 'team_tag_remove',
  // Deletes the link row (a removal), database only, and a second call errors
  // rather than repeating cleanly → not idempotent.
  annotations: { destructive: true, openWorld: false },
  title: 'Detach a tag from a team',
  description:
    'Detaches a tag from a team (Classmoji only — nothing is written to GitHub). Owner only. ' +
    'Identify the tag by tag_name (as shown in list_teams) or tag_id; the tag itself is not ' +
    'deleted, only its link to this team. A tag that is not on this team is reported as not ' +
    "found. Every team keeps at least one tag, so removing a team's only tag is refused " +
    '(code tag_required); attach another with team_tag_add first.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    team: teamRefSchema,
    tag_name: z.string().min(1).optional().describe('Tag name as shown in list_teams'),
    tag_id: z
      .string()
      .min(1)
      .optional()
      .describe('Tag id from list_tags (alternative to tag_name)'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);

    if (!args.tag_name && !args.tag_id) {
      throw new ToolError('invalid_params', 'Provide tag_name or tag_id');
    }

    // list_teams exposes tag NAMES only — no TeamTag row ids — so the row the
    // service deletes is resolved here, inside the authorized classroom (S1),
    // from the team's own tag list. The service remains the single mutation
    // path and re-checks the row against the classroom itself.
    const team = await resolveTeamInClassroom(args.team, ctx);
    const tags = team.tags ?? [];

    let matches;
    if (args.tag_id) {
      matches = tags.filter(tt => tt.tag_id === args.tag_id);
    } else {
      const wanted = (args.tag_name ?? '').trim();
      // Tag is unique on (classroom_id, name) CASE-SENSITIVELY, so 'Frontend'
      // and 'frontend' can both exist: match exactly first, and only fall back
      // to a case-insensitive match when it is unambiguous.
      matches = tags.filter(tt => tt.tag?.name === wanted);
      if (matches.length === 0) {
        matches = tags.filter(tt => tt.tag?.name?.toLowerCase() === wanted.toLowerCase());
      }
    }

    if (matches.length === 0) throw scopedNotFound('Tag');
    if (matches.length > 1) {
      throw new ToolError(
        'invalid_params',
        `Several tags on this team match that name (${matches
          .map(m => m.tag?.name)
          .join(', ')}) — pass tag_id instead`
      );
    }

    let result;
    try {
      result = await ClassmojiService.teamAdmin.removeTeamTag({
        classroomId: classroom.classroomId,
        teamTagId: matches[0].id,
        actor: serviceActor(ctx, 'team_tag_remove'),
      });
    } catch (error) {
      throw mapTeamError(error, 'remove');
    }
    noteServiceAudit(ctx, result.audit);

    return ok({
      success: true,
      team_id: result.teamId,
      team_slug: team.slug,
      tag_id: result.tagId,
      tag_name: matches[0].tag?.name ?? null,
      team_tag_id: result.teamTagId,
    });
  },
};

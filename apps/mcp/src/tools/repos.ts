/**
 * Repo tools — repo_publish / repo_unpublish / repo_sync (plan §5.2 gap 1 — Phase 3).
 * repo_sync runs syncRepository (@classmoji/tasks/repo-sync), the same
 * operation as the web's Sync button.
 *
 * Tier confirmed against apps/webapp/app/routes/admin.$class.repos/action.ts:
 * requireClassroomAdmin — OWNER only (both publish and unpublish intents).
 *
 * repo_publish mirrors admin.$class.repos/helpers.ts publishAssignment. The
 * publish flip is a plain service call (repository.setPublished — fires the
 * repository-published notification); git-repo PROVISIONING is already
 * orchestrated by the `create_git_repos` Trigger.dev pipeline, so per the
 * locked gap policy MCP triggers that task exactly as the route does (typed
 * Tasks.createRepositoriesTask.trigger, same payload, same concurrencyKey) —
 * provisioning is never reimplemented here. Branches mirrored:
 *   - repos already exist (re-publish after unpublish): flip only.
 *   - INDIVIDUAL: trigger repo creation for every enrolled student, flip.
 *   - INDIVIDUAL with no provisionable logins (empty roster / all invites still
 *     pending): flip only — publishing before students enrol is a supported
 *     pre-term state, and joiners are provisioned by activate_membership.
 *   - SELF_FORMED teams: flip only (repos created when students form teams).
 *   - instructor-assigned teams: trigger repo creation per tagged team, flip.
 *   - instructor-assigned teams with no teams yet: flip only.
 *   - every branch but the re-publish first refuses a template provisioning
 *     could not clone (repository.checkTemplate), as repo_create and a
 *     template change in repo_update do.
 * The web additionally mints a Trigger.dev public token so its UI can render
 * a live progress bar — that is a web-UI session concern and is not exposed
 * here (counts are returned instead).
 *
 * S1: the Repository is loaded and its classroom_id compared to the authorized
 * classroom before anything runs, and the authorized classroom id is passed
 * into repository.setPublished so the write itself is scoped.
 *
 * repo_update / repo_delete (issue #457) — OWNER only, the tier of the web edit
 * form (admin.$class.repos_.form, requireClassroomAdmin) and delete intent.
 * Both go through the classroom-SCOPED service writes (repository.update /
 * deleteById with the authorized classroom id), never updateFromForm.
 *   - Structural fields (template, type, team_formation_mode, tag_id, project
 *     template) are refused while the repo is PUBLISHED — provisioning runs in
 *     the background and writes each GitRepo row as that repo is created (and
 *     only once the first assignment is released), so "published with zero
 *     git repos" is the normal state for minutes and a count alone cannot
 *     tell it is safe. They also freeze once ANY GitRepo exists:
 *     provisioned copies already belong to a student or a team. The web freezes
 *     type + team formation on the GitRepo test (hasProvisionedRepos) and the
 *     template on publish; it leaves the tag editable and locks the project
 *     template only once a repo HAS a project — MCP is stricter on both.
 *     One repair path survives the GitRepo lock: setting tag_id on a repo whose
 *     tag is null (the Tag FK is ON DELETE SET NULL, so a deleted tag leaves an
 *     instructor-assigned GROUP repo with none).
 *   - The merged-row rule (instructor-assigned GROUP needs a tag) runs only
 *     when type, team_formation_mode or tag_id is being written, so a
 *     description edit on a repo whose tag was deleted is not locked out.
 *   - GROUP→INDIVIDUAL clears tag_id, team_formation_deadline, max_team_size
 *     (the web leaves them stale), and team fields on an INDIVIDUAL result are
 *     refused rather than written (re-sending a current value passes).
 *   - repo_delete refuses a published repo or one with GitRepo rows (the web's
 *     delete does neither), and the DELETE itself carries both conditions
 *     (repository.deleteIfUnprovisioned), so a publish or a GitRepo landing
 *     between the check and the write is refused too. What it cannot see is a
 *     provisioning run still in flight after an UNPUBLISH: until that task
 *     writes its first GitRepo row, the repo looks unprovisioned. What cascades is
 *     configuration only — assignments with no submissions and their links,
 *     module items, page/slide links, autograding tests — reported and audited.
 * All three content-changing tools refresh the manifest AFTER their audit row,
 * best-effort (refreshManifest).
 */

import { gitTermsFor, orgGit } from '../resources/shape.ts';
import { randomUUID } from 'node:crypto';
import { ClassmojiService } from '@classmoji/services';
import { needsTeamTag, studentReposDue } from '@classmoji/utils';
import Tasks from '@classmoji/tasks';
import {
  RepositorySyncNotFoundError,
  RepositorySyncPartialError,
  syncRepository,
} from '@classmoji/tasks/repo-sync';
import { z } from 'zod';
import { isoDateTime, uuidString } from '@classmoji/utils/zod-formats';
import { reportError } from '@classmoji/utils/error-report';
import { ToolError } from '../mcp/errors.ts';
import { linksFor } from '../links.ts';
import type { ToolDefinition, ToolContext } from '../mcp/registry.ts';
import {
  loadRepositoryInClassroom,
  noteServiceAudit,
  ok,
  OWNER_ONLY,
  requireClassroomCtx,
  scopedNotFound,
  serviceActor,
  writeAudit,
} from './shared.ts';

/** Prisma unique-violation (P2002) — Repository is @@unique([classroom_id, title]). */
function isUniqueTitleViolation(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error as { code?: string }).code === 'P2002';
}

/**
 * Best-effort content-manifest refresh, run AFTER the audit row. saveManifest
 * catches the GitHub write itself but not the database reads that come before
 * it, and the mutation it follows is already committed — so nothing here may
 * fail the call.
 */
async function refreshManifest(classroomId: string): Promise<void> {
  try {
    await ClassmojiService.contentManifest.saveManifest(classroomId);
  } catch (error) {
    console.error('[mcp] content manifest refresh failed:', error);
  }
}

/**
 * Refuse a template provisioning could not clone: none at all, or (Github) one
 * the classroom's app installation cannot see. One lookup, shared with the web
 * (repository.checkTemplate).
 */
async function assertUsableTemplate(
  template: string | null | undefined,
  classroomId: string
): Promise<void> {
  const check = await ClassmojiService.repository.checkTemplate(template, classroomId);
  if (!check.ok) throw new ToolError('invalid_params', check.error, check.reason);
}

/** A project template picker cleared in the web sends null; treat "" the same. */
const emptyToNull = (value: string | null | undefined) => (value === '' ? null : value);

/** The classroom slug drives the task payload + concurrency key (route parity). */
function classroomSlugOf(ctx: ToolContext): string {
  const slug = requireClassroomCtx(ctx).classroom?.slug;
  if (typeof slug !== 'string' || !slug) {
    throw new ToolError('internal', 'Classroom slug unavailable');
  }
  return slug;
}

/**
 * Fire the create_git_repos pipeline exactly as publishAssignment does:
 * same payload shape, same per-classroom concurrency key, fire-and-forget
 * (the web flips visibility regardless — a slow/failed job is recovered via
 * Sync). The rejection handler only guards this long-lived process against
 * an unhandled rejection.
 */
function triggerRepoProvisioning(
  logins: string[],
  repositoryTitle: string,
  classroomSlug: string,
  sessionId: string
): void {
  void Tasks.createRepositoriesTask
    .trigger(
      {
        logins,
        assignmentTitle: repositoryTitle,
        org: classroomSlug,
        sessionId,
      },
      { concurrencyKey: classroomSlug }
    )
    .catch((error: unknown) => {
      console.error('[mcp] create_git_repos trigger failed:', error);
      reportError(error, {
        surface: 'mcp.trigger.create_git_repos',
        tags: { repos: logins.length },
      });
    });
}

/** What `studentReposDue` reads off each of a repository's assignments. */
interface ReleaseDated {
  release_at?: Date | null;
  is_published?: boolean | null;
}

interface RepoPublishArgs {
  classroom: string;
  repository_id: string;
}

export const repoPublishTool: ToolDefinition<RepoPublishArgs> = {
  name: 'repo_publish',
  annotations: { destructive: false, openWorld: true },
  title: 'Publish a repo',
  description:
    'Publishes a repo (assignment container) to students and provisions their git repositories ' +
    'in the background (per-student for individual repos, per-team for instructor-assigned ' +
    'teams; self-formed team repos are created when students form teams). Student ' +
    'repositories are created only once an assignment on the repo is released (published ' +
    'with no release_at, or its release_at has passed) or when it has no assignments: ' +
    'while every assignment is scheduled or a draft, publishing announces the repo, ' +
    'provisioning.waiting_for_release is true, and the repositories are created when the ' +
    'first assignment opens (checked hourly). Owner only. ' +
    'Works before anyone has enrolled — publishing an empty classroom marks the repo available ' +
    'and provisions nothing; students who join later get their repos on join. On Gitlab, ' +
    'provisioning.students_without_gitlab counts students with no Gitlab connected yet: ' +
    'their repositories are created once they connect it. ' +
    'Re-publishing a previously published repo just restores visibility — use repo_sync to ' +
    'backfill missing repositories. An instructor-assigned team repo needs a team tag (tag_id) ' +
    'before its first team repositories: without one it is refused.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    repository_id: uuidString().describe('Repository (assignment container) id'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    const repository = await loadRepositoryInClassroom(args.repository_id, ctx);
    const classroomSlug = classroomSlugOf(ctx);

    const audit = (data: Record<string, unknown>) =>
      writeAudit(ctx, {
        resource_type: 'REPOSITORIES',
        resource_id: repository.id,
        action: 'UPDATE',
        data: { tool: 'repo_publish', ...data },
      });

    // Publish, queuing nothing: a row only when this write flipped the flag
    // (an already-published repository answers the same, with no row). A
    // branch that queues provisioning writes its row either way.
    const publishWithoutProvisioning = async (data: Record<string, unknown>) => {
      const { changed } = await ClassmojiService.repository.setPublished(
        repository.id,
        true,
        classroom.classroomId
      );
      if (changed) await audit({ is_published: true, provisioning_triggered: false, ...data });
    };

    // If repos already exist (re-publish after unpublish), just flip the flag.
    const existingRepos = await ClassmojiService.gitRepo.findByRepository(
      classroomSlug,
      repository.id
    );
    if (existingRepos.length > 0) {
      await publishWithoutProvisioning({ republished: true });
      return ok({
        success: true,
        is_published: true,
        message: `${gitTermsFor(ctx).Repo} re-published. Use repo_sync to update ${gitTermsFor(ctx).repos}.`,
      });
    }

    // Route parity: a missing or unreachable template is refused now, not once
    // per student in the background provisioning run.
    await assertUsableTemplate(repository.template, classroom.classroomId);

    // Student repos are made when the repository's first assignment is
    // released (`studentReposDue`; `create_git_repos` holds the same rule, so
    // a run triggered here would create nothing). Web parity
    // (publishAssignment): publish, queue nothing, and say when they come.
    const waitingForRelease = async () => {
      const assignments = (repository as { assignments?: ReleaseDated[] }).assignments ?? [];
      if (studentReposDue(assignments, new Date())) return null;
      await publishWithoutProvisioning({ waiting_for_release: true });
      const nextRelease = assignments
        .map(assignment => assignment.release_at)
        .filter((date): date is Date => date != null && new Date(date).getTime() > Date.now())
        .sort((a, b) => new Date(a).getTime() - new Date(b).getTime())[0];
      return ok({
        success: true,
        is_published: true,
        provisioning: {
          repos_to_create: 0,
          waiting_for_release: true,
          first_release_at: nextRelease ?? null,
        },
        message:
          `${gitTermsFor(ctx).Repo} published. Student ${gitTermsFor(ctx).repos} are created ` +
          'when its first assignment opens; until then students see the assignment as scheduled.',
      });
    };

    if (repository.type === 'INDIVIDUAL') {
      // Students who can own a repo here: a git account on the classroom's
      // provider (on a self-managed Gitlab, on its server), read in the query,
      // so a class of LMS learners costs one read, not a roster (route parity).
      const logins = (
        await ClassmojiService.classroomMembership.findStudentsWithGitLogin(classroom.classroomId)
      ).map(student => student.login);
      // Gitlab (web parity): a project is named after the student's Gitlab
      // username, so students with no Gitlab connected yet get none until they
      // connect it. Counted so the answer says so.
      const withoutGitlab =
        orgGit(ctx)?.provider === 'GITLAB'
          ? {
              students_without_gitlab:
                await ClassmojiService.classroomMembership.countStudentsWithoutGitLogin(
                  classroom.classroomId
                ),
            }
          : {};

      // Nobody to provision for yet — empty roster (pre-term staging) or no
      // student with a git account on the classroom's provider (learners an LMS
      // launch enrolled), so there is no login to create a repo under.
      // Publish still succeeds (route parity): joining students are provisioned
      // on join, and Sync backfills anyone the join path missed.
      if (logins.length === 0) {
        await publishWithoutProvisioning({ repos_to_create: 0 });
        return ok({
          success: true,
          is_published: true,
          provisioning: { repos_to_create: 0, ...withoutGitlab },
          message: `${gitTermsFor(ctx).Repo} published. Student ${gitTermsFor(ctx).repos} are created as students join.`,
        });
      }

      const waiting = await waitingForRelease();
      if (waiting) return waiting;

      const sessionId = randomUUID();
      triggerRepoProvisioning(logins, repository.title, classroomSlug, sessionId);

      // Publish = "make available to students" — flip visibility immediately;
      // per-student GitHub repos provision in the background (route parity).
      await ClassmojiService.repository.setPublished(repository.id, true, classroom.classroomId);
      await audit({
        is_published: true,
        provisioning_triggered: true,
        repos_to_create: logins.length,
        session_id: sessionId,
      });
      return ok({
        success: true,
        is_published: true,
        provisioning: { repos_to_create: logins.length, ...withoutGitlab },
        message: `${gitTermsFor(ctx).Repo} published. Student ${gitTermsFor(ctx).repos} are being created in the background.`,
      });
    }

    if (repository.team_formation_mode === 'SELF_FORMED') {
      // For self-formed teams, just mark the repository as published — teams
      // and repos are created when students form their teams.
      await publishWithoutProvisioning({});
      return ok({
        success: true,
        is_published: true,
        message: `${gitTermsFor(ctx).Repo} published! Students can now form teams.`,
      });
    }

    // Instructor-assigned teams. No team repos exist here (the re-publish
    // above returned), so a repo with no tag is refused, nothing published.
    if (await needsTeamTag(repository, () => existingRepos.length)) {
      throw new ToolError(
        'invalid_params',
        teamTagAdvice(gitTermsFor(ctx).repo, repository.is_published)
      );
    }
    // A team of learners only can own no repository (create_git_repos passes
    // it over), so it is neither sent nor counted (route parity).
    const withoutGitMember = await ClassmojiService.team.findTeamIdsWithoutGitMember(
      repository.classroom_id
    );
    const teams = (
      await ClassmojiService.team.findByTagId(repository.classroom_id, repository.tag_id)
    ).filter(team => !withoutGitMember.has(team.id));

    // No teams tagged yet (or only teams of learners) — same pre-term staging
    // case as INDIVIDUAL above.
    if (teams.length === 0) {
      await publishWithoutProvisioning({ repos_to_create: 0 });
      return ok({
        success: true,
        is_published: true,
        provisioning: { repos_to_create: 0 },
        message: `${gitTermsFor(ctx).Repo} published. Team ${gitTermsFor(ctx).repos} are created once teams exist.`,
      });
    }

    const waiting = await waitingForRelease();
    if (waiting) return waiting;

    const sessionId = randomUUID();
    triggerRepoProvisioning(
      teams.map(team => team.slug),
      repository.title,
      classroomSlug,
      sessionId
    );

    await ClassmojiService.repository.setPublished(repository.id, true, classroom.classroomId);
    await audit({
      is_published: true,
      provisioning_triggered: true,
      repos_to_create: teams.length,
      session_id: sessionId,
    });
    return ok({
      success: true,
      is_published: true,
      provisioning: { repos_to_create: teams.length },
      message: `${gitTermsFor(ctx).Repo} published. Team ${gitTermsFor(ctx).repos} are being created in the background.`,
    });
  },
};

interface RepoSyncArgs {
  classroom: string;
  repository_id: string;
}

/**
 * repo_sync — the web Sync button (admin.$class.repos `syncAssignment`): both
 * run `syncRepository` (@classmoji/tasks/repo-sync), which creates missing
 * student/team repos and queues released assignments into existing repos that
 * lack them. OWNER only, the tier of the repos page action. The helper loads
 * the repository through the authorized classroom; it is also checked here so
 * an unpublished one is refused with a pointer to repo_publish. Awaited: a
 * trigger failure fails the call. A failure before anything was queued writes
 * no audit row; one after part of the work was queued (`RepositorySyncPartialError`)
 * still writes the row, `partial: true` with the counts queued so far, and asks
 * for another run, which adds only what is still missing once the student
 * repositories exist. Not idempotent: a second call while repos are still being
 * created queues them again. Every call that queued something is its own row;
 * one that found everything in sync (nothing queued, nothing published) writes
 * none.
 */
export const repoSyncTool: ToolDefinition<RepoSyncArgs> = {
  name: 'repo_sync',
  annotations: { destructive: false, openWorld: true },
  title: 'Sync a repo',
  description:
    'Brings a published repo (assignment container) up to date with the class, as the web Sync ' +
    'button does. Creates the missing git repositories: one per student with an accepted invite ' +
    'for an individual repo (on Gitlab, only students who connected Gitlab), one per team for a ' +
    'group repo (teams tagged for it, or self-formed teams once formed). Adds every released ' +
    'assignment (published, or release_at passed) to existing student repositories that lack it ' +
    '(an issue in ISSUE mode, the submission row alone in REPO mode) and marks it published. ' +
    'Work runs in the background; the counts say what was queued. Refuses an unpublished repo: ' +
    'publish it with repo_publish. Refuses an instructor-assigned team repo with no team tag ' +
    '(tag_id) and no team repositories yet. Owner only.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    repository_id: uuidString().describe('Repository (assignment container) id'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    const repository = await loadRepositoryInClassroom(args.repository_id, ctx);
    const terms = gitTermsFor(ctx);

    if (!repository.is_published) {
      throw new ToolError(
        'invalid_params',
        `${terms.Repo} is not published, so it has nothing to sync. Publish it with repo_publish ` +
          `(that creates the student ${terms.repos}).`
      );
    }
    // An instructor-assigned team repo with no tag and no team repos has none
    // to make (needsTeamTag, as repo_publish). With team repos it syncs: they
    // get the released assignments, and no new ones are made.
    const teamRepos = () =>
      ClassmojiService.gitRepo
        .findByRepository(classroomSlugOf(ctx), repository.id)
        .then(repos => repos.length);
    if (await needsTeamTag(repository, teamRepos)) {
      throw new ToolError('invalid_params', teamTagAdvice(terms.repo, true));
    }

    let result: Awaited<ReturnType<typeof syncRepository>>;
    try {
      result = await syncRepository({
        classroomId: classroom.classroomId,
        repositoryId: repository.id,
      });
    } catch (error) {
      if (error instanceof RepositorySyncNotFoundError) throw scopedNotFound('Repo');
      console.error('[mcp] repo_sync failed:', error);
      if (error instanceof RepositorySyncPartialError) {
        await writeAudit(ctx, {
          resource_type: 'REPOSITORIES',
          resource_id: repository.id,
          action: 'UPDATE',
          data: {
            tool: 'repo_sync',
            partial: true,
            repos_to_create: error.reposToCreate,
            assignments_to_add: error.assignmentsToAdd,
          },
        });
        throw new ToolError(
          'internal',
          `Sync was only partly queued. Run repo_sync again once the student ${terms.repos} ` +
            `exist; it adds only what is still missing.`,
          undefined,
          undefined,
          { cause: error }
        );
      }
      throw new ToolError(
        'internal',
        'Sync could not be queued; nothing was changed. Run repo_sync again.',
        undefined,
        undefined,
        { cause: error }
      );
    }

    const { reposToCreate, assignmentsToAdd } = result;
    // Already in sync: nothing was queued or published, so no row.
    if (reposToCreate > 0 || assignmentsToAdd > 0) {
      await writeAudit(ctx, {
        resource_type: 'REPOSITORIES',
        resource_id: repository.id,
        action: 'UPDATE',
        data: {
          tool: 'repo_sync',
          repos_to_create: reposToCreate,
          assignments_to_add: assignmentsToAdd,
        },
      });
    }

    const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
    return ok({
      success: true,
      repos_to_create: reposToCreate,
      assignments_to_add: assignmentsToAdd,
      message:
        reposToCreate === 0 && assignmentsToAdd === 0
          ? `Already in sync: every ${terms.repo} exists and has every released assignment.`
          : `Creating ${plural(reposToCreate, terms.repo, terms.repos)} and adding ` +
            `${plural(assignmentsToAdd, 'assignment', 'assignments')} to existing ${terms.repos}.`,
    });
  },
};

interface RepoUnpublishArgs {
  classroom: string;
  repository_id: string;
}

export const repoUnpublishTool: ToolDefinition<RepoUnpublishArgs> = {
  name: 'repo_unpublish',
  // Reversible visibility flip in our DB (setPublished(false)); no rows removed,
  // no GitHub call — repo_publish flips it back. Not destructive, closed-world.
  annotations: { destructive: false },
  title: 'Unpublish a repo',
  description:
    'Hides a repo (assignment container) from students. Owner only. Existing git repositories ' +
    'are kept; re-publish to restore visibility.',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    repository_id: uuidString().describe('Repository (assignment container) id'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    const repository = await loadRepositoryInClassroom(args.repository_id, ctx);

    const { changed } = await ClassmojiService.repository.setPublished(
      repository.id,
      false,
      classroom.classroomId
    );

    // Already unpublished: nothing changed, so no row (the answer is the same).
    if (changed) {
      await writeAudit(ctx, {
        resource_type: 'REPOSITORIES',
        resource_id: repository.id,
        action: 'UPDATE',
        data: { tool: 'repo_unpublish', is_published: false },
      });
    }

    return ok({
      success: true,
      is_published: false,
      message: `${gitTermsFor(ctx).Repo} unpublished`,
    });
  },
};

interface RepoCreateArgs {
  classroom: string;
  title: string;
  template: string;
  type?: 'INDIVIDUAL' | 'GROUP';
  description?: string;
  tag_id?: string;
  team_formation_mode?: 'INSTRUCTOR' | 'SELF_FORMED';
  team_formation_deadline?: string;
  max_team_size?: number;
  project_template_id?: string;
  project_template_title?: string;
}

export const repoCreateTool: ToolDefinition<RepoCreateArgs> = {
  name: 'repo_create',
  // Commits a content-manifest refresh to the GitHub content repo (best-effort,
  // failure-tolerant) → openWorld. No student repos are provisioned here (that
  // is repo_publish), and nothing is removed → not destructive.
  annotations: { destructive: false, openWorld: true },
  title: 'Create an assignment container (repo)',
  description:
    'Creates an UNPUBLISHED repository (a Github or Gitlab repository template students are provisioned from). ' +
    'Owner only. A repository has no module: it is the submission target of REPO assignments, ' +
    'which live in modules. No student git repos are created — the repo starts hidden; attach ' +
    'assignments with assignment_create (module_id + repository_id), then provision student repos ' +
    'with repo_publish. Grading weight lives on assignments, not the repo. For a GROUP repo with instructor-assigned teams, ' +
    'pass tag_id (a team tag id from list_tags; create one with tag_create). Refreshes the ' +
    "classroom's content manifest on " +
    'Github or Gitlab (best-effort).',
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    title: z.string().min(1).max(200).describe('Repo/lab title (unique per classroom)'),
    template: z
      .string()
      .min(1)
      .max(200)
      .describe(
        'Template students are provisioned from at publish: owner/name on Github, group/.../repository on Gitlab'
      ),
    type: z
      .enum(['INDIVIDUAL', 'GROUP'])
      .optional()
      .describe('Individual or group repo (default INDIVIDUAL)'),
    description: z.string().max(2000).optional(),
    tag_id: uuidString()
      .optional()
      .describe('Team tag id from list_tags (GROUP with instructor-assigned teams)'),
    team_formation_mode: z
      .enum(['INSTRUCTOR', 'SELF_FORMED'])
      .optional()
      .describe('GROUP only (default INSTRUCTOR)'),
    team_formation_deadline: isoDateTime().optional().describe('GROUP only (ISO 8601)'),
    // min 2: the web form's team-size input floor.
    max_team_size: z.number().int().min(2).optional().describe('GROUP only (at least 2)'),
    project_template_id: z
      .string()
      .optional()
      .describe('Github Projects V2 template node_id (Github classrooms only)'),
    project_template_title: z.string().optional().describe('Human-readable project template name'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    const type = args.type ?? 'INDIVIDUAL';
    const teamMode = args.team_formation_mode ?? 'INSTRUCTOR';

    // S1 for the other cross-record reference: a supplied tag must be one of
    // THIS classroom's tags (the one tag rule, organizationTag.isClassroomTag).
    if (
      args.tag_id &&
      !(await ClassmojiService.organizationTag.isClassroomTag(args.tag_id, classroom.classroomId))
    ) {
      throw scopedNotFound('Tag');
    }

    // Mirror the web superRefine: instructor-assigned GROUP teams need a tag.
    if (type === 'GROUP' && teamMode === 'INSTRUCTOR' && !args.tag_id) {
      throw new ToolError(
        'invalid_params',
        'A GROUP repo with instructor-assigned teams requires tag_id'
      );
    }

    // Github Projects have no Gitlab counterpart: refuse rather than store a
    // template nothing will ever use.
    if (args.project_template_id !== undefined) {
      const row = await ClassmojiService.classroom.findById(classroom.classroomId);
      if (row?.git_organization?.provider === 'GITLAB') {
        throw new ToolError(
          'invalid_params',
          'project_template_id is for Github classrooms only; Gitlab has no Github Projects.'
        );
      }
    }
    // Web form parity: a template that cannot be cloned is refused on save.
    await assertUsableTemplate(args.template, classroom.classroomId);

    let created;
    let createAudit;
    try {
      // The repository service records the create (REPOSITORIES / CREATE).
      ({ repository: created, audit: createAudit } = await ClassmojiService.repository.create(
        {
          // classroom_id is ALWAYS the authorized classroom, never request input.
          classroom_id: classroom.classroomId,
          title: args.title,
          template: args.template,
          type,
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.tag_id !== undefined ? { tag_id: args.tag_id } : {}),
          ...(type === 'GROUP'
            ? {
                team_formation_mode: teamMode,
                ...(args.team_formation_deadline !== undefined
                  ? { team_formation_deadline: new Date(args.team_formation_deadline) }
                  : {}),
                ...(args.max_team_size !== undefined ? { max_team_size: args.max_team_size } : {}),
              }
            : {}),
          ...(args.project_template_id !== undefined
            ? { project_template_id: emptyToNull(args.project_template_id) }
            : {}),
          ...(args.project_template_title !== undefined
            ? { project_template_title: emptyToNull(args.project_template_title) }
            : {}),
        },
        serviceActor(ctx, 'repo_create')
      ));
    } catch (error) {
      if (isTagGone(error)) throw scopedNotFound('Tag');
      if (isUniqueTitleViolation(error)) {
        throw new ToolError(
          'invalid_params',
          'A repo with this title already exists in this classroom.'
        );
      }
      throw error;
    }
    noteServiceAudit(ctx, createAudit);

    // Mirror the web create flow: refresh the content manifest.
    await refreshManifest(classroom.classroomId);

    return ok({
      success: true,
      repository: {
        id: created.id,
        title: created.title,
        slug: created.slug,
        url: linksFor(ctx).repository(created.title),
        type: created.type,
        is_published: created.is_published,
      },
    });
  },
};

// ─── repo_update / repo_delete (issue #457) ─────────────────────────────────

/**
 * The answer when publish or sync refuses a repo for its missing team tag
 * (needsTeamTag). repo_update refuses a tag_id change while the repo is
 * published, so a published repo is unpublished first.
 */
function teamTagAdvice(repo: string, published: boolean): string {
  return (
    `Pick the team tag whose teams each get a ${repo}: ` +
    (published
      ? 'unpublish it (repo_unpublish), set tag_id with repo_update (see list_tags), then publish it again ' +
        '(repo_publish); students get a notice for the unpublish and again for the publish.'
      : 'set tag_id with repo_update (see list_tags).')
  );
}

/**
 * The scoped service writes throw this when the row is gone by the time the
 * write runs (deleted between the S1 load and the write).
 */
function isRepoGone(error: unknown): boolean {
  return error instanceof Error && error.message === 'Repository not found in classroom';
}

/**
 * The tag is not one of the classroom's at the write: the repository service
 * refuses it, or the database refuses the repository's tag foreign key
 * (P2003 on `repositories_tag_id_fkey`, the tag deleted after the service's
 * check). Answered as the tool's own check answers it.
 */
function isTagGone(error: unknown): boolean {
  if (error instanceof Error && error.message === 'Tag not found in classroom') return true;
  const { code, meta } = (error ?? {}) as {
    code?: unknown;
    meta?: { driverAdapterError?: { cause?: { constraint?: { index?: unknown } } } };
  };
  if (code !== 'P2003') return false;
  return meta?.driverAdapterError?.cause?.constraint?.index === 'repositories_tag_id_fkey';
}

/** Load the dependents of a repository already verified to be in the classroom. */
async function loadDependents(repositoryId: string, classroomId: string) {
  const dependents = await ClassmojiService.repository.findDependents(repositoryId, classroomId);
  // Only reachable if the row vanished between the S1 load and this read.
  if (!dependents) throw scopedNotFound('Repo');
  return dependents;
}

interface RepoUpdateArgs {
  classroom: string;
  repository_id: string;
  description?: string | null;
  template?: string;
  type?: 'INDIVIDUAL' | 'GROUP';
  tag_id?: string | null;
  team_formation_mode?: 'INSTRUCTOR' | 'SELF_FORMED';
  team_formation_deadline?: string | null;
  max_team_size?: number | null;
  project_template_id?: string | null;
  project_template_title?: string | null;
}

type RepoPatchField = Exclude<keyof RepoUpdateArgs, 'classroom' | 'repository_id'>;

const REPO_PATCH_FIELDS: readonly RepoPatchField[] = [
  'description',
  'template',
  'type',
  'tag_id',
  'team_formation_mode',
  'team_formation_deadline',
  'max_team_size',
  'project_template_id',
  'project_template_title',
];

/** Fields baked into provisioned copies: frozen once any GitRepo exists. */
const STRUCTURAL_FIELDS: ReadonlySet<RepoPatchField> = new Set<RepoPatchField>([
  'template',
  'type',
  'team_formation_mode',
  'tag_id',
  'project_template_id',
  'project_template_title',
]);

/** Team settings that mean nothing on an INDIVIDUAL repo; cleared on GROUP→INDIVIDUAL. */
const CLEARED_ON_INDIVIDUAL: readonly RepoPatchField[] = [
  'tag_id',
  'team_formation_deadline',
  'max_team_size',
];

type PatchValue = string | number | Date | null;

/** Equal as stored values — dates by instant, absent and null alike. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    const instant = (v: unknown) => (v instanceof Date ? v.getTime() : v == null ? null : NaN);
    return instant(a) === instant(b);
  }
  return (a ?? null) === (b ?? null);
}

export const repoUpdateTool: ToolDefinition<RepoUpdateArgs> = {
  name: 'repo_update',
  // Commits a content-manifest refresh to GitHub (best-effort) → openWorld. An
  // edit in place; the only values it clears are team fields a GROUP→INDIVIDUAL
  // switch makes meaningless → not destructive.
  annotations: { destructive: false, openWorld: true },
  title: 'Update a repo (assignment container)',
  description:
    'Edits a repository (assignment container); read it first with list_repos. Owner only. Pass ' +
    'only the fields to change; null clears a nullable field. The title is fixed (git repo names ' +
    'derive from it) and grading weight lives on assignments. template, type, ' +
    'team_formation_mode, tag_id and the project template are STRUCTURAL: refused while the repo ' +
    'is published (unpublish with repo_unpublish, update, then republish with repo_publish) and ' +
    'once student/team git repos exist — except setting tag_id on a repo that has none. ' +
    'description, and on GROUP repos team_formation_deadline and max_team_size, stay editable. ' +
    'Team fields apply to GROUP repos only. A GROUP repo with instructor-assigned teams needs a ' +
    'tag_id (ids from list_tags; create one with tag_create). Switching to INDIVIDUAL clears ' +
    'tag_id, team_formation_deadline ' +
    "and max_team_size. Refreshes the classroom's content manifest on GitHub (best-effort).",
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    repository_id: uuidString().describe('Repository (assignment container) id'),
    description: z.string().max(2000).nullable().optional(),
    template: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('GitHub template repo name students are provisioned from'),
    type: z.enum(['INDIVIDUAL', 'GROUP']).optional(),
    tag_id: uuidString().nullable().optional().describe('Team tag id from list_tags (GROUP only)'),
    team_formation_mode: z.enum(['INSTRUCTOR', 'SELF_FORMED']).optional().describe('GROUP only'),
    team_formation_deadline: isoDateTime()
      .nullable()
      .optional()
      .describe('GROUP only (ISO 8601); null clears it'),
    // min 2: the web form's team-size input floor.
    max_team_size: z
      .number()
      .int()
      .min(2)
      .nullable()
      .optional()
      .describe('GROUP only (at least 2)'),
    project_template_id: z
      .string()
      .nullable()
      .optional()
      .describe('GitHub Projects V2 template node_id; null or "" clears it'),
    project_template_title: z
      .string()
      .nullable()
      .optional()
      .describe('Human-readable project template name; null or "" clears it'),
  },
  handler: async (args, ctx) => {
    const supplied = REPO_PATCH_FIELDS.filter(field => args[field] !== undefined);
    if (supplied.length === 0) {
      throw new ToolError(
        'invalid_params',
        `Provide at least one of: ${REPO_PATCH_FIELDS.join(', ')}`
      );
    }

    const classroom = requireClassroomCtx(ctx);
    const repository = await loadRepositoryInClassroom(args.repository_id, ctx);

    // S1 for the cross-record reference, exactly as repo_create checks it.
    if (
      args.tag_id &&
      !(await ClassmojiService.organizationTag.isClassroomTag(args.tag_id, classroom.classroomId))
    ) {
      throw scopedNotFound('Tag');
    }

    const patch: Partial<Record<RepoPatchField, PatchValue>> = {};
    for (const field of supplied) {
      const value = args[field];
      if (field === 'team_formation_deadline' && typeof value === 'string') {
        patch[field] = new Date(value);
      } else if (field === 'project_template_id' || field === 'project_template_title') {
        // Web parity: a cleared project template picker stores null, never "".
        patch[field] = emptyToNull(value as string | null);
      } else {
        patch[field] = value as PatchValue;
      }
    }
    const current = repository as unknown as Record<RepoPatchField, unknown>;

    // Re-sending a field's current value is not a change, so it passes both locks.
    const structuralChanges = supplied.filter(
      field => STRUCTURAL_FIELDS.has(field) && !sameValue(patch[field], current[field])
    );
    if (structuralChanges.length > 0) {
      // Provisioning is asynchronous: a published repo may have zero GitRepo
      // rows for minutes while its copies are being created, so publish — not
      // the count — is the first lock.
      if (repository.is_published) {
        throw new ToolError(
          'invalid_params',
          `${structuralChanges.join(', ')} cannot change while the repo is published — ` +
            'unpublish it (repo_unpublish), update it, then republish it (repo_publish).',
          'REPO_PUBLISHED',
          { fields: structuralChanges }
        );
      }

      // Repair path: a repo whose tag is null (e.g. the tag was deleted) may be
      // given one even after copies exist.
      const locked = structuralChanges.filter(
        field => !(field === 'tag_id' && current.tag_id == null && patch.tag_id != null)
      );
      if (locked.length > 0) {
        const dependents = await loadDependents(repository.id, classroom.classroomId);
        const provisioned = dependents._count.git_repos;
        if (provisioned > 0) {
          throw new ToolError(
            'invalid_params',
            `${provisioned} student/team git repo(s) already exist for this repo, so ` +
              `${locked.join(', ')} can no longer change. description, and on GROUP repos ` +
              'team_formation_deadline and max_team_size, stay editable.',
            'REPOS_PROVISIONED',
            { fields: locked }
          );
        }
      }
    }

    // Web form parity: a changed template that cannot be cloned is refused.
    if (structuralChanges.includes('template')) {
      await assertUsableTemplate(patch.template as string, classroom.classroomId);
    }

    const mergedType = (patch.type ?? repository.type) as 'INDIVIDUAL' | 'GROUP';
    if (mergedType === 'INDIVIDUAL') {
      const groupOnly = supplied.filter(
        field =>
          (field === 'team_formation_mode' || CLEARED_ON_INDIVIDUAL.includes(field)) &&
          patch[field] !== null &&
          !sameValue(patch[field], current[field])
      );
      if (groupOnly.length > 0) {
        throw new ToolError('invalid_params', `${groupOnly.join(', ')} apply to GROUP repos only`);
      }
      // GROUP→INDIVIDUAL: clear the team settings rather than leave them behind
      // as the web form does. Only on the flip itself (which the structural
      // lock has already vetted) — an edit to a row that is already INDIVIDUAL
      // never writes a field the caller did not name.
      if (repository.type === 'GROUP') {
        for (const field of CLEARED_ON_INDIVIDUAL) {
          if (patch[field] === undefined && current[field] != null) patch[field] = null;
        }
      }
    }

    // Validate the MERGED row — the web superRefine: instructor-assigned GROUP
    // teams need a tag. Only when the write touches what the rule is about: a
    // repo whose tag was deleted (FK SET NULL) must still take a description
    // edit. Like the superRefine, it fires on an explicit INSTRUCTOR only — a
    // stored null mode is not treated as INSTRUCTOR.
    if ('type' in patch || 'team_formation_mode' in patch || 'tag_id' in patch) {
      const mergedMode = patch.team_formation_mode ?? repository.team_formation_mode;
      const mergedTag = patch.tag_id !== undefined ? patch.tag_id : repository.tag_id;
      if (mergedType === 'GROUP' && mergedMode === 'INSTRUCTOR' && !mergedTag) {
        throw new ToolError(
          'invalid_params',
          'A GROUP repo with instructor-assigned teams requires tag_id (see list_tags)'
        );
      }
    }

    // The patch keys are the validated field names above; the values are the
    // zod-checked enums/strings/numbers, and the deadline is already a Date.
    let updated;
    try {
      // The repository service records the columns that changed (their old
      // and new values; a description by name and length).
      const result = await ClassmojiService.repository.update(
        repository.id,
        patch as Parameters<typeof ClassmojiService.repository.update>[1],
        classroom.classroomId,
        serviceActor(ctx, 'repo_update')
      );
      updated = result.repository;
      noteServiceAudit(ctx, result.audit);
    } catch (error) {
      if (isRepoGone(error)) throw scopedNotFound('Repo');
      if (isTagGone(error)) throw scopedNotFound('Tag');
      throw error;
    }
    // Reachable: update() re-reads the row after writing it, and a delete can
    // land between the two queries.
    if (!updated) throw scopedNotFound('Repo');

    await refreshManifest(classroom.classroomId);

    return ok({
      success: true,
      repository: {
        id: updated.id,
        title: updated.title,
        slug: updated.slug,
        url: linksFor(ctx).repository(updated.title),
        type: updated.type,
        is_published: updated.is_published,
        template: updated.template,
        tag: updated.tag ? { id: updated.tag.id, name: updated.tag.name } : null,
        team_formation_mode: updated.team_formation_mode,
        team_formation_deadline: updated.team_formation_deadline?.toISOString() ?? null,
        max_team_size: updated.max_team_size,
        project_template_id: updated.project_template_id,
        project_template_title: updated.project_template_title,
        description: updated.description,
      },
    });
  },
};

interface RepoDeleteArgs {
  classroom: string;
  repository_id: string;
  confirm: true;
}

export const repoDeleteTool: ToolDefinition<RepoDeleteArgs> = {
  name: 'repo_delete',
  // Removes the repository and cascades its assignments → destructive,
  // confirm-gated by the schema. The manifest refresh commits to GitHub →
  // openWorld.
  annotations: { destructive: true, openWorld: true },
  title: 'Delete a repo (assignment container)',
  description:
    'Permanently deletes an UNPUBLISHED repository (assignment container) that has no student or ' +
    'team git repos yet. Owner only, destructive, requires confirm:true. A published repo is ' +
    'refused (unpublish it first); one whose student repos were already created is refused too — ' +
    'delete that from the web app. THIS CANNOT BE UNDONE and cascades: every assignment that ' +
    "submits through it (with its page/slide and calendar-event links), plus the repo's own " +
    'module items, page/slide links and autograding tests, go with it — all counted in the ' +
    'response; linked quizzes are kept but unlinked. Nothing on GitHub is deleted. Refreshes ' +
    "the classroom's content manifest (best-effort).",
  scope: 'write',
  roles: OWNER_ONLY,
  inputSchema: {
    classroom: z.string().describe("Classroom reference as 'org/slug'"),
    repository_id: uuidString().describe('Repository (assignment container) id'),
    confirm: z
      .literal(true)
      .describe('Must be true — acknowledges its assignments are deleted with it'),
  },
  handler: async (args, ctx) => {
    const classroom = requireClassroomCtx(ctx);
    const repository = await loadRepositoryInClassroom(args.repository_id, ctx);

    if (repository.is_published) {
      throw new ToolError(
        'invalid_params',
        'This repo is published — unpublish it first (repo_unpublish). A repo whose student ' +
          'repositories were already created can only be deleted from the web app.',
        'REPO_PUBLISHED'
      );
    }

    const provisionedRefusal = (count: number) =>
      new ToolError(
        'invalid_params',
        `${count} student/team git repo(s) were already created from this repo — delete it ` +
          'from the web app instead.',
        'REPOS_PROVISIONED'
      );

    const dependents = await loadDependents(repository.id, classroom.classroomId);
    if (dependents._count.git_repos > 0) throw provisionedRefusal(dependents._count.git_repos);

    // The DELETE itself carries "unpublished and nothing provisioned", so a
    // publish or a GitRepo landing since the checks above is refused, not lost.
    // The repository service records the delete with its cascade
    // (REPOSITORIES / DELETE), read under the delete's own lock.
    const outcome = await ClassmojiService.repository.deleteIfUnprovisioned(
      repository.id,
      classroom.classroomId,
      serviceActor(ctx, 'repo_delete')
    );
    noteServiceAudit(ctx, outcome.audit);
    if (outcome.status === 'not_found') throw scopedNotFound('Repo');
    if (outcome.status === 'published') {
      throw new ToolError(
        'invalid_params',
        'This repo was published while the delete ran — nothing was deleted.',
        'REPO_PUBLISHED'
      );
    }
    if (outcome.status === 'provisioned') throw provisionedRefusal(outcome.gitRepos);

    // The cascade's blast radius, for the audit trail and the response. Link
    // rows target a repository OR an assignment, so the two levels never overlap.
    const assignmentsDeleted = dependents.assignments.map(a => ({ id: a.id, title: a.title }));
    const sumOver = (key: 'pages' | 'slides' | 'calendarEventLinks') =>
      dependents.assignments.reduce((total, a) => total + a._count[key], 0);
    const cascade = {
      module_items_removed: dependents._count.module_items,
      page_links_removed: dependents._count.pages,
      slide_links_removed: dependents._count.slides,
      assignment_page_links_removed: sumOver('pages'),
      assignment_slide_links_removed: sumOver('slides'),
      calendar_event_links_removed: sumOver('calendarEventLinks'),
      autograding_tests_deleted: dependents._count.autograding_tests,
      quizzes_unlinked: dependents._count.quizzes,
    };

    await refreshManifest(classroom.classroomId);

    return ok({
      success: true,
      deleted_repository_id: repository.id,
      title: repository.title,
      assignments_deleted: assignmentsDeleted,
      assignments_deleted_count: assignmentsDeleted.length,
      ...cascade,
    });
  },
};
